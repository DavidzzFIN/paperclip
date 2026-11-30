import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentRuntimeState, agents } from "@paperclipai/db";
import {
  PROVIDER_RATE_LIMITS_STATE_KEY,
  mergeProviderRateLimitSnapshots,
  parseProviderRateLimitSnapshot,
  providerRateLimitSnapshotFromNotice,
  readProviderRateLimits,
  type ProviderRateLimitSnapshot,
} from "@paperclipai/shared";
import { publishLiveEvent } from "./live-events.js";

/**
 * Keep the latest provider rate-limit snapshot an agent's harness reported.
 * The snapshot is account data the harness observed while running this agent;
 * it lives in the agent's company-scoped runtime state and never drives
 * execution (the provider-limit wait reads typed run failures instead).
 *
 * Safe to repeat: replaying the same notice merges to the same snapshot.
 * Returns true when the stored snapshot changed.
 */
export async function recordAgentProviderRateLimits(
  db: Db,
  binding: { companyId: string; agentId: string },
  event: { eventType: string; payload: Record<string, unknown> },
): Promise<boolean> {
  const next = providerRateLimitSnapshotFromNotice(event.eventType, event.payload);
  if (!next) return false;
  return storeAgentProviderRateLimits(db, binding, next);
}

/**
 * Keep the snapshot a CLI adapter returned with its run result (Claude's
 * `rate_limit_event`). Untrusted input: anything that does not validate is
 * ignored. Returns true when the stored snapshot changed.
 */
export async function recordAgentProviderRateLimitSnapshot(
  db: Db,
  binding: { companyId: string; agentId: string },
  raw: unknown,
): Promise<boolean> {
  const next = parseProviderRateLimitSnapshot(raw);
  if (!next) return false;
  const connectionId = typeof (raw as Record<string, unknown>)?.connectionId === "string"
    ? (raw as Record<string, string>).connectionId : null;
  return storeAgentProviderRateLimits(db, binding, next, connectionId);
}

/** Snapshots per AI connection the agent ran on, keyed by connection id. */
export const PROVIDER_RATE_LIMITS_BY_CONNECTION_KEY = "providerRateLimitsByConnection";

async function storeAgentProviderRateLimits(
  db: Db,
  binding: { companyId: string; agentId: string },
  next: ProviderRateLimitSnapshot,
  connectionId: string | null = null,
): Promise<boolean> {
  const changed = await db.transaction(async (tx) => {
    const agent = await tx
      .select({ adapterType: agents.adapterType })
      .from(agents)
      .where(and(eq(agents.id, binding.agentId), eq(agents.companyId, binding.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!agent) return false;
    await tx
      .insert(agentRuntimeState)
      .values({ agentId: binding.agentId, companyId: binding.companyId, adapterType: agent.adapterType, stateJson: {} })
      .onConflictDoNothing({ target: agentRuntimeState.agentId });
    // Lock the row so concurrent runs merge in order instead of overwriting.
    const existing = await tx
      .select({ stateJson: agentRuntimeState.stateJson })
      .from(agentRuntimeState)
      .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (!existing) return false;
    const stored = readProviderRateLimits(existing.stateJson);
    const merged = mergeProviderRateLimitSnapshots(stored, next);
    if (stored && !connectionId && JSON.stringify(stored) === JSON.stringify(merged)) return false;
    const byConnection = connectionId && /^[\w-]{1,128}$/.test(connectionId) ? (() => {
      const stored = (existing.stateJson as Record<string, unknown> | null)?.[PROVIDER_RATE_LIMITS_BY_CONNECTION_KEY];
      const map = stored && typeof stored === "object" && !Array.isArray(stored) ? { ...(stored as Record<string, unknown>) } : {};
      const prior = readProviderRateLimits({ [PROVIDER_RATE_LIMITS_STATE_KEY]: map[connectionId] });
      map[connectionId] = mergeProviderRateLimitSnapshots(prior, next);
      const keys = Object.keys(map);
      for (const key of keys.slice(0, Math.max(0, keys.length - 8))) delete map[key];
      return map;
    })() : null;
    const patch = JSON.stringify({ [PROVIDER_RATE_LIMITS_STATE_KEY]: merged, ...(byConnection ? { [PROVIDER_RATE_LIMITS_BY_CONNECTION_KEY]: byConnection } : {}) });
    await tx
      .update(agentRuntimeState)
      .set({ stateJson: sql`coalesce(${agentRuntimeState.stateJson}, '{}'::jsonb) || ${patch}::jsonb` })
      .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)));
    return true;
  });
  if (changed) {
    publishLiveEvent({
      companyId: binding.companyId,
      type: "agent.runtime_state.updated",
      payload: { agentId: binding.agentId },
    });
  }
  return changed;
}

/** Runtime state keys that describe the provider account, not the session. */
export function preservedAccountRuntimeState(stateJson: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const snapshot = stateJson?.[PROVIDER_RATE_LIMITS_STATE_KEY];
  const byConnection = stateJson?.[PROVIDER_RATE_LIMITS_BY_CONNECTION_KEY];
  return {
    ...(snapshot === undefined ? {} : { [PROVIDER_RATE_LIMITS_STATE_KEY]: snapshot }),
    ...(byConnection === undefined ? {} : { [PROVIDER_RATE_LIMITS_BY_CONNECTION_KEY]: byConnection }),
  };
}

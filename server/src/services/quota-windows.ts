import type { ProviderQuotaResult, QuotaWindow } from "@paperclipai/shared";
import { PROVIDER_RATE_LIMITS_STATE_KEY, readProviderRateLimits, type ProviderRateLimitSnapshot } from "@paperclipai/shared";
import { redactDiagnosticText } from "@paperclipai/adapter-utils";
import { listServerAdapters } from "../adapters/registry.js";
import { logger } from "../middleware/logger.js";
import { createHash } from "node:crypto";
import { eq, inArray, and } from "drizzle-orm";
import { agentRuntimeState, agents, companySecrets, companySecretVersions, userSecretDefinitions, type Db } from "@paperclipai/db";
import { fetchCodexQuota } from "@paperclipai/adapter-codex-local/server";
import { fetchClaudeQuota } from "@paperclipai/adapter-claude-local/server";
import { fetchGrokCliQuota, grokHomeHasUsableAuth, resolveManagedGrokHomeDir } from "@paperclipai/adapter-grok-local/server";
import { aiConnectionService } from "./ai-connections.js";
import { trackIdleWork } from "./task-admission.js";
import { PROVIDER_RATE_LIMITS_BY_CONNECTION_KEY } from "./agent-provider-rate-limits.js";

const accountRequests = new Map<string, { expires: number; result: Promise<ProviderQuotaResult> }>();
const publicError = "Subscription quota is currently unavailable. Check usage with your provider.";
const rateLimitedError = "The provider limits how often subscription usage can be read. Paperclip will read it again later.";
const DEFAULT_RATE_LIMIT_MS = 5 * 60_000;
const MAX_RATE_LIMIT_MS = 6 * 60 * 60_000;
/** Per user and connection: when the provider allows the next usage read. */
const rateLimitedUntil = new Map<string, number>();
/** Per user and connection: the last successful reading, shown while reads are refused. */
const lastReadings = new Map<string, ProviderQuotaResult>();

function boundedSet<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key);
  if (map.size >= 500) map.delete(map.keys().next().value!);
  map.set(key, value);
}

/** The wait a 429 asked for, from the fetcher's "retry after Ns" note. */
export function quotaRetryDelayMs(message: string): number | null {
  if (!/\b429\b/.test(message)) return null;
  const seconds = Number(message.match(/retry after (\d{1,6})s/)?.[1]);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RATE_LIMIT_MS) : DEFAULT_RATE_LIMIT_MS;
}

function rateLimitedResult(base: Omit<ProviderQuotaResult, "ok" | "windows">, connectionKey: string, until: number): ProviderQuotaResult {
  const retryAt = new Date(until).toISOString();
  const last = lastReadings.get(connectionKey);
  if (last?.ok) return { ...base, ok: true, windows: last.windows, capturedAt: last.capturedAt, retryAt };
  return { ...base, ok: false, windows: [], errorFamily: "rate_limited", error: rateLimitedError, retryAt };
}

const GROK_QUOTA_TTL_MS = 10 * 60_000;
const GROK_QUOTA_FAILURE_TTL_MS = 30 * 60_000;
/** Per company: the last Grok plan reading (or failure) and when to read again. */
const grokReadings = new Map<string, { expires: number; result: Promise<ProviderQuotaResult | null> }>();

/**
 * Grok's plan allowance, read from its TUI on this host with the login the
 * company's Grok agents use (the company Grok home when it holds a sign-in,
 * otherwise the server user's). Only for companies with a Grok agent; a read
 * opens the TUI for a few seconds, so readings are cached.
 */
async function readCompanyGrokQuota(db: Db, companyId: string): Promise<ProviderQuotaResult | null> {
  const cached = grokReadings.get(companyId);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = (async (): Promise<ProviderQuotaResult | null> => {
    const grokAgents = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.adapterType, "grok_local"))).limit(1);
    if (grokAgents.length === 0) return null;
    const companyHome = resolveManagedGrokHomeDir(process.env, companyId);
    const grokHome = await grokHomeHasUsableAuth(companyHome) ? companyHome : null;
    try {
      const windows = await fetchGrokCliQuota({ grokHome });
      const plan = windows.map(window => /\(([^)]+)\)/.exec(window.label)?.[1]).find(Boolean);
      return { provider: "xai", accountKey: `grok:${companyId}`, accountLabel: plan ? `Grok (${plan})` : "Grok",
        source: "grok-cli", ok: true, capturedAt: new Date().toISOString(), windows };
    } catch (error) {
      logger.warn({ companyId, diagnostic: redactDiagnosticText(error instanceof Error ? error.message : String(error)).slice(0, 200) },
        "Grok plan usage unavailable");
      boundedSet(grokReadings, companyId, { expires: Date.now() + GROK_QUOTA_FAILURE_TTL_MS, result: Promise.resolve(null) });
      return null;
    }
  })().catch((error) => {
    logger.warn({ err: error, companyId }, "Could not read Grok plan usage");
    return null;
  });
  boundedSet(grokReadings, companyId, { expires: Date.now() + GROK_QUOTA_TTL_MS, result });
  return result;
}

/** A run-reported snapshot this recent makes a usage-endpoint read unnecessary. */
const FRESH_AGENT_SNAPSHOT_MS = 15 * 60_000;
const AGENT_WINDOW_LABELS: Record<string, string> = {
  five_hour: "Current session",
  seven_day: "Current week (all models)",
  seven_day_sonnet: "Current week (Sonnet only)",
  seven_day_opus: "Current week (Opus only)",
};

/**
 * Claude subscription snapshots the company's agents reported: the newest one
 * overall, and the newest per AI connection the runs used.
 */
export async function companyClaudeRateLimits(db: Db, companyId: string): Promise<{
  latest: ProviderRateLimitSnapshot | null;
  byConnection: Map<string, ProviderRateLimitSnapshot>;
}> {
  const rows = await db.select({ stateJson: agentRuntimeState.stateJson }).from(agentRuntimeState)
    .where(eq(agentRuntimeState.companyId, companyId));
  const newer = (a: ProviderRateLimitSnapshot | null | undefined, b: ProviderRateLimitSnapshot) =>
    !a || Date.parse(b.observedAt) > Date.parse(a.observedAt) ? b : a;
  let latest: ProviderRateLimitSnapshot | null = null;
  const byConnection = new Map<string, ProviderRateLimitSnapshot>();
  for (const row of rows) {
    const state = (row.stateJson ?? {}) as Record<string, unknown>;
    const snapshot = readProviderRateLimits(state);
    if (snapshot?.provider === "anthropic" && snapshot.windows.length > 0) latest = newer(latest, snapshot);
    const map = state[PROVIDER_RATE_LIMITS_BY_CONNECTION_KEY];
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const [connectionId, value] of Object.entries(map as Record<string, unknown>)) {
      const entry = readProviderRateLimits({ [PROVIDER_RATE_LIMITS_STATE_KEY]: value });
      if (entry?.provider !== "anthropic" || entry.windows.length === 0) continue;
      byConnection.set(connectionId, newer(byConnection.get(connectionId), entry)!);
    }
  }
  return { latest, byConnection };
}

/** Quota windows from a run-reported snapshot; a window whose reset passed reads as unused. */
export function quotaWindowsFromAgentSnapshot(snapshot: ProviderRateLimitSnapshot, now = Date.now()): QuotaWindow[] {
  return snapshot.windows.flatMap((window) => {
    const label = AGENT_WINDOW_LABELS[window.id];
    if (!label) return [];
    const reset = window.resetsAt !== null && Date.parse(window.resetsAt) <= now;
    return [{
      label,
      usedPercent: reset ? 0 : window.usedPercent === null ? null : Math.min(100, Math.round(window.usedPercent)),
      resetsAt: reset ? null : window.resetsAt,
      valueLabel: null,
      detail: null,
    }];
  });
}

/**
 * Subscription quota for the company. Each Claude connection shows the windows
 * its agents last reported while running on it (the CLI's rate_limit_event),
 * which costs no request; Anthropic's usage endpoint is read only when that
 * report is stale or missing, because it rate-limits reads for hours. Reports
 * from before runs recorded their connection count only while one Claude
 * connection exists, or none (the host's own login).
 */
export async function fetchCompanyQuotaWindows(db: Db, companyId: string, userId: string): Promise<ProviderQuotaResult[]> {
  const reports = await companyClaudeRateLimits(db, companyId).catch((error) => {
    logger.warn({ err: error, companyId }, "Could not read the subscription usage agents reported");
    return { latest: null, byConnection: new Map<string, ProviderRateLimitSnapshot>() };
  });
  const [connected, grok] = await Promise.all([
    fetchConnectedQuotaWindows(db, companyId, userId, { claudeReports: reports.byConnection, legacyClaudeReport: reports.latest }),
    readCompanyGrokQuota(db, companyId),
  ]);
  const results = grok ? [...connected, grok] : connected;
  if (reports.latest && !results.some((result) => result.provider === "anthropic")) {
    return [agentReportResult({ provider: "anthropic", accountKey: `agent-runs:${companyId}` }, reports.latest), ...results];
  }
  return results;
}

function agentReportResult(base: Partial<ProviderQuotaResult> & { provider: string }, snapshot: ProviderRateLimitSnapshot): ProviderQuotaResult {
  return { ...base, ok: true, errorFamily: undefined, error: undefined, retryAt: undefined,
    source: "agent-runs", capturedAt: snapshot.observedAt, windows: quotaWindowsFromAgentSnapshot(snapshot) };
}

/** Managed connections use their own credentials regardless of where agents run.
 * Never silently substitute the control-plane host's login for a remote account. */
async function fetchConnectedQuotaWindows(db: Db, companyId: string, userId: string,
  options: { claudeReports: Map<string, ProviderRateLimitSnapshot>; legacyClaudeReport: ProviderRateLimitSnapshot | null }): Promise<ProviderQuotaResult[]> {
  const service = aiConnectionService(db);
  const accounts = await service.quotaAccounts(companyId, userId);
  if (!accounts.length) {
    return ["anthropic", "openai"].map(provider => ({ provider, ok: false,
      accountKey: `unconnected:${companyId}:${provider}`, source: "managed-connection",
      errorFamily: "credentials_unavailable", error: "Connect a subscription account in AI connections to view its quota.", windows: [] }));
  }
  // Resolve revision metadata before consulting the cache, so rotation and
  // revocation cannot serve windows associated with an old credential.
  const secretIds = accounts.flatMap(row => row.grant.credentialSecretRefs.map(ref => ref.secretId));
  const readRevisions = async (ids: string[]) => ids.length ? await db.select({ id: companySecrets.id, latestVersion: companySecrets.latestVersion, status: companySecrets.status, versionStatus: companySecretVersions.status, revokedAt: companySecretVersions.revokedAt, definitionId: companySecrets.userSecretDefinitionId, definitionStatus: userSecretDefinitions.status, definitionDeletedAt: userSecretDefinitions.deletedAt })
    .from(companySecrets).leftJoin(companySecretVersions, and(eq(companySecretVersions.secretId, companySecrets.id), eq(companySecretVersions.version, companySecrets.latestVersion))).leftJoin(userSecretDefinitions, and(eq(userSecretDefinitions.id, companySecrets.userSecretDefinitionId), eq(userSecretDefinitions.companyId, companyId))).where(and(eq(companySecrets.companyId, companyId), inArray(companySecrets.id, ids))) : [];
  const revisions = await readRevisions(secretIds);
  const identity = (row: (typeof accounts)[number], metadata: typeof revisions) => ({
    provider: row.summary.provider,
    accountKey: createHash("sha256").update(JSON.stringify([companyId, row.connection.id, row.grant.id,
      row.connection.updatedAt, row.grant.updatedAt,
      row.grant.credentialSecretRefs.map(ref => [ref.secretId, metadata.find(r => r.id === ref.secretId)]),
    ])).digest("hex"),
    accountLabel: row.summary.name, source: "managed-connection",
  });
  async function readAccount(row: (typeof accounts)[number]): Promise<ProviderQuotaResult> {
    let base = identity(row, revisions);
    const { accountKey } = base;
    const definitionUnavailable = row.grant.credentialSecretRefs.some(ref => {
      const revision = revisions.find(value => value.id === ref.secretId);
      return revision && (revision.status !== "active" || revision.versionStatus === "disabled" || revision.revokedAt != null
        || (revision.definitionId && (revision.definitionStatus !== "active" || revision.definitionDeletedAt !== null)));
    });
    if (row.summary.status !== "connected" || definitionUnavailable) {
      return { ...base, ok: false, errorFamily: "credentials_unavailable", error: publicError, windows: [] };
    }
    const report = base.provider === "anthropic" ? claudeReportFor(row.connection.id) : null;
    if (report && Date.now() - Date.parse(report.observedAt) < FRESH_AGENT_SNAPSHOT_MS) return agentReportResult(base, report);
    const key = `${userId}:${accountKey}`;
    // A rate limit belongs to the provider account, so it outlives credential rotation.
    const connectionKey = `${userId}:${row.connection.id}:${row.grant.id}`;
    const limitedUntil = rateLimitedUntil.get(connectionKey) ?? 0;
    if (limitedUntil > Date.now()) return rateLimitedResult(base, connectionKey, limitedUntil);
    let pending = accountRequests.get(key);
    if (!pending || pending.expires <= Date.now()) {
      const controller = new AbortController();
      // The HTTP deadline can expire while an OAuth exchange still needs to
      // save its consumed token. Track the actual work, not its timeout wrapper.
      const result = trackIdleWork((async (): Promise<ProviderQuotaResult> => {
        let credentialResolved = false;
        try {
          const value = await service.credential(row);
          controller.signal.throwIfAborted();
          credentialResolved = true;
          let windows;
          if (base.provider === "openai") {
            let auth;
            try { auth = JSON.parse(value); } catch { throw new Error("credentials_unavailable"); }
            const token = auth.tokens?.access_token ?? auth.accessToken;
            if (typeof token !== "string" || !token) {
              return { ...base, ok: false, errorFamily: "credentials_unavailable", error: publicError, windows: [] };
            }
            const read = (auth: { tokens?: { access_token?: string; account_id?: string | null }; accessToken?: string; accountId?: string | null }) =>
              fetchCodexQuota(auth.tokens?.access_token ?? auth.accessToken!, auth.tokens?.account_id ?? auth.accountId ?? null, controller.signal);
            try { windows = await read(auth); }
            catch (error) {
              if (!(error instanceof Error) || !/\b401\b/.test(error.message)) throw error;
              auth = JSON.parse(await service.refreshQuotaCredential(row, value, controller.signal));
              // Rotation changes both the grant and secret revision. Return and
              // cache the observation under the identity the next poll will see.
              const refreshed = (await service.quotaAccounts(companyId, userId)).find(candidate =>
                candidate.connection.id === row.connection.id && candidate.grant.id === row.grant.id);
              if (!refreshed || refreshed.summary.status !== "connected") throw new Error("credentials_unavailable");
              base = identity(refreshed, await readRevisions(refreshed.grant.credentialSecretRefs.map(ref => ref.secretId)));
              // A reconnect can race the completed refresh. Bind the value and
              // cache identity to one revision, rather than label old quota with
              // a newer account's key. A concurrent change defers this poll.
              const refreshedValue = await service.credential(refreshed);
              const verified = (await service.quotaAccounts(companyId, userId)).find(candidate =>
                candidate.connection.id === row.connection.id && candidate.grant.id === row.grant.id);
              if (!verified || verified.summary.status !== "connected") throw new Error("credentials_unavailable");
              const verifiedIdentity = identity(verified, await readRevisions(verified.grant.credentialSecretRefs.map(ref => ref.secretId)));
              if (verifiedIdentity.accountKey !== base.accountKey) throw new Error("provider_unavailable");
              auth = JSON.parse(refreshedValue);
              controller.signal.throwIfAborted();
              windows = await read(auth);
            }
          } else {
            windows = await fetchClaudeQuota(value, controller.signal);
          }
          const reading: ProviderQuotaResult = { ...base, ok: true, windows, capturedAt: new Date().toISOString() };
          rateLimitedUntil.delete(connectionKey);
          boundedSet(lastReadings, connectionKey, reading);
          return reading;
        } catch (error) {
          const message = error instanceof Error ? error.message : "Quota unavailable";
          const retryDelay = quotaRetryDelayMs(message);
          if (retryDelay !== null) {
            const until = Date.now() + retryDelay;
            boundedSet(rateLimitedUntil, connectionKey, until);
            logger.warn({ companyId, accountKey, provider: base.provider, retryAt: new Date(until).toISOString() }, "Connected account quota rate limited");
            return rateLimitedResult(base, connectionKey, until);
          }
          const missing = message === "credentials_unavailable";
          const invalid = message === "authentication_required" || (credentialResolved && /\b401\b|refresh_token_(?:reused|expired|invalidated)/i.test(message));
          const errorFamily = missing ? "credentials_unavailable" : invalid ? "authentication_required"
            : credentialResolved && /\b403\b/.test(message) ? "permission_denied" : "provider_unavailable";
          logger.warn({ companyId, accountKey, provider: base.provider, authenticationFailed: invalid, errorFamily,
            diagnostic: redactDiagnosticText(message).slice(0, 500) }, "Connected account quota unavailable");
          return { ...base, ok: false, windows: [], error: publicError,
            errorFamily };
        }
      })());
      const bounded: Promise<ProviderQuotaResult> = withQuotaTimeout(base.provider, result, () => controller.abort()).then(quota => {
        const observation = { ...base, ...quota, ...(quota.ok || quota.errorFamily === "rate_limited" ? {} : { error: publicError }) };
        if (observation.ok && observation.accountKey !== accountKey) {
          if (accountRequests.get(key)?.result === bounded) accountRequests.delete(key);
          if (accountRequests.size >= 500) accountRequests.delete(accountRequests.keys().next().value!);
          accountRequests.set(`${userId}:${observation.accountKey}`, { result: Promise.resolve(observation), expires: Date.now() + 30_000 });
        }
        return observation;
      });
      pending = { result: bounded, expires: Date.now() + 30_000 };
      if (accountRequests.size >= 500) accountRequests.delete(accountRequests.keys().next().value!);
      accountRequests.set(key, pending);
    }
    return pending.result;
  }
  const claudeConnections = new Set(accounts.filter(row => row.summary.provider === "anthropic").map(row => row.connection.id));
  function claudeReportFor(connectionId: string): ProviderRateLimitSnapshot | null {
    return options.claudeReports.get(connectionId)
      ?? (claudeConnections.size === 1 ? options.legacyClaudeReport : null);
  }
  // A stale report still beats no reading, or an older one, when the endpoint refuses.
  async function readAccountOrReport(row: (typeof accounts)[number]): Promise<ProviderQuotaResult> {
    const result = await readAccount(row);
    const report = result.provider === "anthropic" ? claudeReportFor(row.connection.id) : null;
    if (!report || result.source === "agent-runs") return result;
    const capturedAt = result.ok && result.capturedAt ? Date.parse(result.capturedAt) : -Infinity;
    return !result.ok || Date.parse(report.observedAt) > capturedAt
      ? agentReportResult({ provider: result.provider, accountKey: result.accountKey, accountLabel: result.accountLabel }, report)
      : result;
  }
  const results: ProviderQuotaResult[] = new Array(accounts.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, accounts.length) }, async () => {
    while (next < accounts.length) {
      const index = next++;
      results[index] = await readAccountOrReport(accounts[index]);
    }
  }));
  return results;
}

const QUOTA_PROVIDER_TIMEOUT_MS = 20_000;

function providerSlugForAdapterType(type: string): string {
  switch (type) {
    case "claude_local":
      return "anthropic";
    case "codex_local":
      return "openai";
    default:
      return type;
  }
}

/**
 * Asks each registered adapter for its provider quota windows and aggregates the results.
 * Adapters that don't implement getQuotaWindows() are silently skipped.
 * Individual adapter failures are caught and returned as error results rather than
 * letting one provider's outage block the entire response.
 */
export async function fetchAllQuotaWindows(): Promise<ProviderQuotaResult[]> {
  const adapters = listServerAdapters().filter((a) => a.getQuotaWindows != null);

  const settled = await Promise.allSettled(
    adapters.map((adapter) => withQuotaTimeout(adapter.type, Promise.resolve().then(() => adapter.getQuotaWindows!()))),
  );

  return settled.map((result, i) => {
    const adapterType = adapters[i]!.type;
    const quota: ProviderQuotaResult = result.status === "fulfilled" ? result.value : {
      provider: providerSlugForAdapterType(adapterType),
      ok: false,
      error: String(result.reason),
      windows: [],
    };
    if (quota.ok) return { ...quota, error: undefined };
    logger.warn({
      adapterType,
      errorFamily: quota.errorFamily,
      diagnostic: redactDiagnosticText(quota.error ?? "Quota probe failed").slice(0, 2_000),
    }, "Provider subscription quota unavailable");
    return { ...quota, error: "Subscription quota is currently unavailable. Check usage with your provider." };
  });
}

async function withQuotaTimeout(
  adapterType: string,
  task: Promise<ProviderQuotaResult>,
  onTimeout?: () => void,
): Promise<ProviderQuotaResult> {
  let timeoutId: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      task,
      new Promise<ProviderQuotaResult>((resolve) => {
        timeoutId = setTimeout(() => {
          onTimeout?.();
          resolve({
            provider: providerSlugForAdapterType(adapterType),
            ok: false,
            error: `quota polling timed out after ${Math.round(QUOTA_PROVIDER_TIMEOUT_MS / 1000)}s`,
            windows: [],
          });
        }, QUOTA_PROVIDER_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

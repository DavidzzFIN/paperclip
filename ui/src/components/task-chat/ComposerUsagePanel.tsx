import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useMemo } from "react";
import { isAntigravityAgent, type Agent, type CostByAgent, type QuotaWindow } from "@paperclipai/shared";
import { costsApi } from "@/api/costs";
import { queryKeys } from "@/lib/queryKeys";
import { formatCents, formatTokens } from "@/lib/utils";

/** The subscription provider whose quota windows the server can report for this agent, if any. */
export function usageQuotaProvider(agent: Pick<Agent, "adapterType" | "adapterConfig"> | null | undefined): "anthropic" | "openai" | "xai" | null {
  if (!agent) return null;
  if (agent.adapterType === "claude_local") return "anthropic";
  if (agent.adapterType === "grok_local") return "xai";
  if (agent.adapterType === "codex_local") return "openai";
  const config = agent.adapterConfig !== null && typeof agent.adapterConfig === "object" && !Array.isArray(agent.adapterConfig)
    ? agent.adapterConfig as Record<string, unknown> : {};
  if (agent.adapterType === "paperclip_runner" && config.provider === "acpx") {
    if (config.acpxAgent === "claude") return "anthropic";
    if (config.acpxAgent === "codex") return "openai";
  }
  return null;
}

function startOfToday(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function startOfMonth(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

function UsageTotals({ label, row, loading }: { label: string; row: CostByAgent | undefined; loading: boolean }) {
  const tokens = row ? row.inputTokens + row.cachedInputTokens + row.outputTokens : 0;
  return (
    <div className="min-w-0 rounded-md border border-border/60 px-2.5 py-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      {loading ? (
        <div className="mt-1 text-sm text-muted-foreground">Loading…</div>
      ) : (
        <>
          <div className="mt-0.5 text-sm font-medium tabular-nums">
            {formatTokens(tokens)} tokens
            {row && row.costCents > 0 ? <span className="text-muted-foreground"> · {formatCents(row.costCents)}</span> : null}
          </div>
          <div className="text-xs tabular-nums text-muted-foreground">
            {row
              ? `${formatTokens(row.inputTokens)} in · ${formatTokens(row.cachedInputTokens)} cached · ${formatTokens(row.outputTokens)} out`
              : "No recorded usage"}
          </div>
          {row && row.unpricedEventCount > 0 ? (
            <div className="text-xs text-muted-foreground">Some usage has no known price, so the cost is incomplete.</div>
          ) : null}
        </>
      )}
    </div>
  );
}

const WINDOW_LABELS: Record<string, string> = {
  "Current session": "5-hour session",
  "Current week (all models)": "Weekly (all models)",
  "Current week (Sonnet only)": "Weekly (Sonnet only)",
  "Current week (Opus only)": "Weekly (Opus only)",
};

function formatTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

function QuotaWindowRow({ window }: { window: QuotaWindow }) {
  const used = window.usedPercent;
  const resets = formatTime(window.resetsAt);
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium">{WINDOW_LABELS[window.label] ?? window.label}</span>
        <span className="tabular-nums text-muted-foreground">
          {used !== null ? `${Math.round(used)}% used` : window.valueLabel ?? "Not reported"}
          {resets ? ` · resets ${resets}` : ""}
        </span>
      </div>
      {used !== null ? (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-foreground/70" style={{ width: `${Math.min(100, Math.max(0, used))}%` }} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The result of `/usage`: the assignee's recorded token usage and cost today and
 * this month, plus its subscription quota windows where the provider reports them.
 */
export function ComposerUsagePanel({ companyId, agentId, agent, onClose }: {
  companyId: string;
  agentId: string | null;
  agent: Agent | undefined;
  onClose: () => void;
}) {
  const range = useMemo(() => {
    const now = new Date();
    return { today: startOfToday(now).toISOString(), month: startOfMonth(now).toISOString(), to: now.toISOString() };
  }, []);
  const quotaProvider = usageQuotaProvider(agent);
  const today = useQuery({
    queryKey: [...queryKeys.costs(companyId, range.today, range.to), "by-agent"],
    queryFn: () => costsApi.byAgent(companyId, range.today, range.to),
    enabled: Boolean(agentId),
  });
  const month = useQuery({
    queryKey: [...queryKeys.costs(companyId, range.month, range.to), "by-agent"],
    queryFn: () => costsApi.byAgent(companyId, range.month, range.to),
    enabled: Boolean(agentId),
  });
  const quota = useQuery({
    queryKey: queryKeys.usageQuotaWindows(companyId),
    queryFn: () => costsApi.quotaWindows(companyId),
    enabled: Boolean(agentId && quotaProvider),
    staleTime: 30_000,
  });
  const quotaResults = (quota.data ?? []).filter(result => result.provider === quotaProvider);
  const providerName = quotaProvider === "openai" ? "OpenAI" : quotaProvider === "xai" ? "xAI" : "Anthropic";
  const error = today.error ?? month.error;

  return (
    <div className="mx-1 mb-2 rounded-lg border border-border bg-muted/30 p-3 text-sm" data-testid="task-chat-composer-usage" role="region" aria-label="Usage">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="font-medium">Usage{agent?.name ? ` · ${agent.name}` : ""}</div>
        <button type="button" className="rounded p-0.5 text-muted-foreground hover:text-foreground" aria-label="Close usage" onClick={onClose}>
          <X className="size-4" aria-hidden />
        </button>
      </div>
      {!agentId ? (
        <div className="text-muted-foreground">Assign an agent to see its usage.</div>
      ) : error ? (
        <div className="text-muted-foreground">Usage is unavailable right now.</div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <UsageTotals label="Today" loading={today.isPending} row={today.data?.find(row => row.agentId === agentId)} />
            <UsageTotals label="This month" loading={month.isPending} row={month.data?.find(row => row.agentId === agentId)} />
          </div>
          <div className="space-y-2">
            <div className="text-xs font-medium text-muted-foreground">Subscription limits</div>
            {!quotaProvider ? (
              <div className="text-xs text-muted-foreground">
                {isAntigravityAgent(agent)
                  ? "Google Antigravity does not report subscription limits to Paperclip. Check them in your Google account."
                  : "This agent's provider does not report subscription limits to Paperclip."}
              </div>
            ) : quota.isPending ? (
              <div className="text-xs text-muted-foreground">Loading…</div>
            ) : quota.error || quotaResults.length === 0 ? (
              <div className="text-xs text-muted-foreground">Subscription limits are unavailable right now.</div>
            ) : (
              quotaResults.map(result => (
                <div key={result.accountKey ?? result.provider} className="space-y-1.5">
                  {result.accountLabel ? <div className="text-xs">{result.accountLabel}</div> : null}
                  {result.ok && result.windows.length > 0
                    ? result.windows.map(window => <QuotaWindowRow key={window.label} window={window} />)
                    : result.retryAt
                      ? null
                      : <div className="text-xs text-muted-foreground">{result.error ?? "No limits reported."}</div>}
                  {result.retryAt ? (
                    <div className="text-xs text-muted-foreground">
                      {result.ok
                        ? `Reading from ${formatTime(result.capturedAt) ?? "earlier"}. ${providerName} limits how often usage can be read; it updates after ${formatTime(result.retryAt) ?? "a while"}.`
                        : `${providerName} limits how often usage can be read. Try /usage again after ${formatTime(result.retryAt) ?? "a while"}.`}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

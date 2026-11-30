import { useQuery } from "@tanstack/react-query";
import type { ProviderQuotaResult, QuotaWindow } from "@paperclipai/shared";
import { costsApi } from "@/api/costs";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { useCompany } from "../context/CompanyContext";

const PROVIDER_NAMES: Record<string, string> = { anthropic: "Claude", openai: "Codex", xai: "Grok" };

function isModelSpecific(label: string) {
  return /sonnet|opus|spark|extra|credit/i.test(label);
}

/** The rolling session window (5 hours) and the all-models weekly window, when reported. */
export function pickUsageWindows(windows: QuotaWindow[]) {
  const session = windows.find(w => !isModelSpecific(w.label) && /session|5.?h|hour/i.test(w.label)) ?? null;
  const week = windows.find(w => !isModelSpecific(w.label) && /week|7.?d/i.test(w.label)) ?? null;
  return { session, week };
}

function formatReset(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

function UsageBar({ label, window }: { label: string; window: QuotaWindow }) {
  const percent = window.usedPercent;
  const reset = formatReset(window.resetsAt);
  const tone = percent === null ? "bg-muted-foreground/40" : percent >= 90 ? "bg-red-500" : percent >= 70 ? "bg-amber-500" : "bg-emerald-500";
  return (
    <div className="min-w-0 flex-1" title={reset ? `${label}: ${percent ?? "?"}% used · resets ${reset}` : undefined}>
      <div className="flex items-baseline justify-between gap-1 text-[11px] leading-4">
        <span className="text-muted-foreground">{label}</span>
        <span className="tabular-nums font-medium">{percent === null ? "—" : `${percent}%`}</span>
      </div>
      <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-muted" role="meter" aria-label={label}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
        <div className={cn("h-full rounded-full transition-[width]", tone)} style={{ width: `${Math.min(100, Math.max(0, percent ?? 0))}%` }} />
      </div>
      {reset ? <div className="mt-0.5 truncate text-[10px] leading-3 text-muted-foreground">resets {reset}</div> : null}
    </div>
  );
}

function ProviderUsage({ result, showName }: { result: ProviderQuotaResult; showName: boolean }) {
  const { session, week } = pickUsageWindows(result.windows);
  if (!session && !week) return null;
  const name = PROVIDER_NAMES[result.provider] ?? result.provider;
  return (
    <div className="space-y-1">
      {showName ? <div className="truncate text-[11px] font-medium text-muted-foreground">{result.provider === "anthropic" ? name : result.accountLabel ?? name}</div> : null}
      <div className="flex gap-3">
        {session ? <UsageBar label="5h" window={session} /> : null}
        {week ? <UsageBar label="Week" window={week} /> : null}
      </div>
    </div>
  );
}

/**
 * Quick view of the subscription windows the company's agents run on: the
 * 5-hour session and the weekly limit. Hidden until some provider reports them.
 */
export function SidebarUsageMeter({ className }: { className?: string }) {
  const { selectedCompanyId } = useCompany();
  const quota = useQuery({
    queryKey: queryKeys.usageQuotaWindows(selectedCompanyId ?? ""),
    queryFn: () => costsApi.quotaWindows(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: true,
  });
  const results = (quota.data ?? []).filter(result => result.ok && result.windows.length > 0
    && (pickUsageWindows(result.windows).session || pickUsageWindows(result.windows).week));
  if (results.length === 0) return null;
  return (
    <div className={cn("space-y-2 border-t border-border px-3 py-2", className)} data-testid="sidebar-usage-meter">
      {results.map(result => (
        <ProviderUsage key={result.accountKey ?? result.provider} result={result} showName={results.length > 1 || result.provider !== "anthropic"} />
      ))}
    </div>
  );
}

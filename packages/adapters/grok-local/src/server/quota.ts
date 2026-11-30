import { spawn } from "node:child_process";
import type { QuotaWindow } from "@paperclipai/shared";


/**
 * Grok's plan allowance (for example "Weekly limit (SuperGrok)") is shown only
 * by `/usage` inside the TUI: `grok usage` refuses on the shell route and the
 * headless stream reports tokens, not the allowance. So this opens the TUI in
 * a pseudo-terminal, sends `/usage`, and reads the "Usage limit" tab.
 */

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78]|\x1b_[^\x1b]*\x1b\\/g;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

export function cleanGrokTerminalText(raw: string): string[] {
  return raw.replace(ANSI, "\n").replace(/\r/g, "\n").split("\n").map(line => line.replace(/[│┌┐└┘─]/g, " ").trim()).filter(Boolean);
}

/** "December 4, 22:07" → ISO, read in this process's time zone (the TUI's), rolled to the next year when already past. */
export function parseGrokResetText(text: string, now = new Date()): string | null {
  const match = /([A-Za-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?,?\s+(\d{1,2}):(\d{2})/.exec(text);
  if (!match) return null;
  const month = MONTHS.indexOf(match[1]!.toLowerCase());
  if (month < 0) return null;
  const explicitYear = match[3] ? Number(match[3]) : null;
  const build = (year: number) => new Date(year, month, Number(match[2]), Number(match[4]), Number(match[5]));
  let date = build(explicitYear ?? now.getFullYear());
  if (!explicitYear && date.getTime() < now.getTime() - 24 * 60 * 60_000) date = build(now.getFullYear() + 1);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Read every "<name> limit (<plan>)" block of the Usage limit tab: its percent and reset. */
export function parseGrokUsageText(raw: string, now = new Date()): QuotaWindow[] {
  const lines = cleanGrokTerminalText(raw);
  const windows: QuotaWindow[] = [];
  for (let i = 0; i < lines.length; i++) {
    const label = lines[i]!;
    if (!/^[A-Za-z][\w -]*\blimit\b.*$/i.test(label) || /usage/i.test(label) || label.length > 80) continue;
    let usedPercent: number | null = null;
    let resetsAt: string | null = null;
    for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
      const line = lines[j]!;
      if (j > i + 1 && /\blimit\b/i.test(line) && !/^resets?/i.test(line)) break;
      const percent = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line);
      if (percent && usedPercent === null) usedPercent = Math.min(100, Math.max(0, Math.round(Number(percent[1]))));
      const reset = /^resets?:?\s*(.+)$/i.exec(line);
      if (reset && resetsAt === null) resetsAt = parseGrokResetText(reset[1]!, now);
    }
    if (usedPercent === null) continue;
    if (windows.some(window => window.label === label)) continue;
    windows.push({ label, usedPercent, resetsAt, valueLabel: null, detail: null });
  }
  return windows;
}

function probeCommand(command: string): string {
  // Size the terminal so the TUI lays the modal out, then type /usage and Enter.
  // The caller kills the whole process group once the modal has rendered.
  const feed = "(sleep 7; printf '/usage'; sleep 1; printf '\\r'; sleep 30)";
  const inner = `stty cols 120 rows 40 2>/dev/null; exec ${command}`;
  const quoted = `'${inner.replace(/'/g, `'\\''`)}'`;
  return process.platform === "darwin"
    ? `${feed} | script -q /dev/null sh -c ${quoted}`
    : `${feed} | script -q -e -f -c ${quoted} /dev/null`;
}

/**
 * Plan allowance windows from Grok's TUI. `grokHome` selects the login
 * (`GROK_HOME`); omit it for the process user's `~/.grok`. The probe runs in
 * its own process group, which is always killed, so no TUI outlives a read.
 */
export async function fetchGrokCliQuota(options: { grokHome?: string | null; command?: string; timeoutMs?: number } = {}): Promise<QuotaWindow[]> {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: "xterm-256color", COLUMNS: "120", LINES: "40" };
  delete env.XAI_API_KEY;
  delete env.NO_COLOR;
  if (options.grokHome) env.GROK_HOME = options.grokHome;
  const command = options.command ?? "grok";
  if (!/^[\w./-]+$/.test(command)) throw new Error("grok_quota_command_invalid");
  const output = await new Promise<string>((resolve) => {
    const child = spawn("sh", ["-c", probeCommand(command)], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let buffer = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      resolve(buffer);
    };
    const timer = setTimeout(finish, options.timeoutMs ?? 25_000);
    const onData = (chunk: Buffer) => {
      if (buffer.length < 8 * 1024 * 1024) buffer += chunk.toString("utf8");
      // The Usage limit tab is drawn once a percent and its reset line are on screen.
      if (parseGrokUsageText(buffer).some(window => window.resetsAt !== null)) setTimeout(finish, 300);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", finish);
    child.on("exit", finish);
  });
  const windows = parseGrokUsageText(output);
  if (windows.length > 0) return windows;
  const text = cleanGrokTerminalText(output).join(" ").toLowerCase();
  if (text.includes("not signed in") || text.includes("sign in to")) throw new Error("grok_not_signed_in");
  if (text.includes("managed by your team")) return [];
  throw new Error("grok_usage_not_rendered");
}

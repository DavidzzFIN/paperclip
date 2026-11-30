import { describe, expect, it } from "vitest";
import { claudeRateLimitSnapshot, parseClaudeStreamJson } from "./parse.js";

const event = {
  type: "rate_limit_event",
  rate_limit_info: {
    status: "allowed",
    resetsAt: 1796081400,
    rateLimitType: "five_hour",
    overageStatus: "rejected",
    isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0.21, resetsAt: 1796081400, status: "allowed" },
      seven_day: { utilization: 0.59, resetsAt: 1796310000, status: "allowed" },
    },
  },
  session_id: "s",
};

describe("Claude rate_limit_event", () => {
  it("reads the 5-hour and weekly windows from a stream", () => {
    const stdout = [JSON.stringify(event), JSON.stringify({ type: "result", result: "ok", session_id: "s" })].join("\n");
    const parsed = parseClaudeStreamJson(stdout);
    expect(parsed.rateLimits?.windows).toEqual([
      expect.objectContaining({ id: "five_hour", usedPercent: 21, resetsAt: new Date(1796081400 * 1000).toISOString(), status: "allowed" }),
      expect.objectContaining({ id: "seven_day", usedPercent: 59, resetsAt: new Date(1796310000 * 1000).toISOString() }),
    ]);
    expect(parsed.rateLimits?.limitReached).toBeNull();
  });

  it("merges single-window events and marks a rejected window as reached", () => {
    const first = claudeRateLimitSnapshot(event.rate_limit_info);
    const next = claudeRateLimitSnapshot({ status: "rejected", rateLimitType: "seven_day", resetsAt: 1796310000 }, first);
    expect(next?.windows.find(w => w.id === "five_hour")?.usedPercent).toBe(21);
    expect(next?.windows.find(w => w.id === "seven_day")).toMatchObject({ usedPercent: 100, status: "rejected" });
    expect(next?.limitReached).toMatchObject({ windowId: "seven_day" });
  });

  it("returns no snapshot for a stream without rate limit events", () => {
    expect(parseClaudeStreamJson(JSON.stringify({ type: "result", result: "ok" })).rateLimits).toBeNull();
  });
});

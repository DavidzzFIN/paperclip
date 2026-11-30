import { describe, expect, it } from "vitest";
import { parseGrokResetText, parseGrokUsageText } from "./quota.js";

const screen = [
  "\x1b[2J\x1b[H┌──────── [✗] ─┐",
  "│ Context usage   Usage limit   Session info │",
  "\x1b[1mWeekly limit (SuperGrok)\x1b[0m",
  "█████████░░░░░░░░░░░░",
  "30%",
  "Resets: December 4, 22:07",
  "Loading session usage…",
].join("\r\n");

describe("Grok /usage", () => {
  it("reads the plan's weekly allowance and reset from the TUI", () => {
    const now = new Date(2026, 10, 30, 12, 0);
    expect(parseGrokUsageText(screen, now)).toEqual([{
      label: "Weekly limit (SuperGrok)",
      usedPercent: 30,
      resetsAt: new Date(2026, 11, 4, 22, 7).toISOString(),
      valueLabel: null,
      detail: null,
    }]);
  });

  it("rolls a reset date that already passed into next year", () => {
    expect(parseGrokResetText("January 2, 08:00", new Date(2026, 11, 30, 12, 0))).toBe(new Date(2027, 0, 2, 8, 0).toISOString());
  });

  it("returns nothing before the Usage limit tab renders", () => {
    expect(parseGrokUsageText("Loading usage…\r\nUsage limit")).toEqual([]);
  });
});

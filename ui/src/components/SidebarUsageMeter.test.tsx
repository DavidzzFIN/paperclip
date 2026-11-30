import { describe, expect, it } from "vitest";
import { pickUsageWindows } from "./SidebarUsageMeter";

const w = (label: string, usedPercent: number) => ({ label, usedPercent, resetsAt: null, valueLabel: null, detail: null });

describe("pickUsageWindows", () => {
  it("picks the session and all-models weekly windows, not model-specific ones", () => {
    const picked = pickUsageWindows([
      w("Current week (Sonnet only)", 10),
      w("Current session", 21),
      w("Current week (all models)", 59),
      w("Extra usage", 0),
    ]);
    expect(picked.session?.usedPercent).toBe(21);
    expect(picked.week?.usedPercent).toBe(59);
  });

  it("returns nothing when no session or weekly window is reported", () => {
    expect(pickUsageWindows([w("Credits", 5)])).toEqual({ session: null, week: null });
  });
});

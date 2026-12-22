import { describe, expect, it } from "vitest";
import { buildTradeRiskWatch, type TradeRiskWatchInput } from "@/lib/tradeRiskWatch";

const base = (overrides: Partial<TradeRiskWatchInput> = {}): TradeRiskWatchInput => ({
  ticker: "UNOMINDA",
  status: "OPEN",
  direction: "LONG",
  currency: "INR",
  currentPrice: 1400,
  projectedStop: 1337.95,
  effectiveTrailingStop: null,
  projectedTarget: 1635.58,
  remainingQuantity: 210,
  progressState: "ON_TRACK",
  risk: { state: "NORMAL", recommendation: "STAY", reasons: [], coverageWarning: null },
  revisedPlan: { action: "FOLLOW_ORIGINAL", protectiveStop: 1337.95, revisedTarget: 1635.58 },
  ...overrides,
});

describe("buildTradeRiskWatch", () => {
  it("returns null for closed trades", () => {
    expect(buildTradeRiskWatch(base({ status: "CLOSED" }))).toBeNull();
  });

  it("flags stop breach with exact gap and exit action", () => {
    const watch = buildTradeRiskWatch(base({
      currentPrice: 1329.8,
      progressState: "STOP_BREACHED",
      revisedPlan: { action: "EXIT", protectiveStop: 1337.95, revisedTarget: 1635.58 },
    }));
    expect(watch?.level).toBe("BREACHED");
    expect(watch?.badgeLabel).toBe("STOP BREACHED");
    expect(watch?.headline).toContain("₹1337.95");
    expect(watch?.requiredAction).toContain("Exit remaining 210 shares");
  });

  it("warns when price is within 1.5% above the stop", () => {
    const watch = buildTradeRiskWatch(base({ currentPrice: 1350 }));
    expect(watch?.level).toBe("NEAR_STOP");
    expect(watch?.badgeLabel).toBe("NEAR STOP");
    expect(watch?.requiredAction).toContain("automatically");
  });

  it("reports SAFE cushion when price is comfortably above stop", () => {
    const watch = buildTradeRiskWatch(base({ currentPrice: 1450 }));
    expect(watch?.level).toBe("SAFE");
    expect(watch?.badgeLabel).toBe("PROTECTED");
    expect(watch?.headline).toContain("+8.4% above stop");
  });

  it("handles missing quote cleanly", () => {
    const watch = buildTradeRiskWatch(base({ currentPrice: null, progressState: "NO_QUOTE" }));
    expect(watch?.level).toBe("UNVERIFIED");
    expect(watch?.requiredAction).toContain("Monitoring paused");
  });

  it("handles target reached runner extension", () => {
    const watch = buildTradeRiskWatch(base({
      currentPrice: 1650,
      progressState: "TARGET_REACHED",
      revisedPlan: { action: "EXTEND_RUNNER", protectiveStop: 1580, revisedTarget: 1750 },
    }));
    expect(watch?.level).toBe("TARGET_HIT");
    expect(watch?.badgeLabel).toBe("RUNNER ACTIVE");
    expect(watch?.requiredAction).toContain("₹1750.00");
  });
});

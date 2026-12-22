import { describe, expect, it } from "vitest";
import { buildTradeRiskWatch, type TradeRiskWatchInput } from "@/lib/tradeRiskWatch";

const base = (overrides: Partial<TradeRiskWatchInput> = {}): TradeRiskWatchInput => ({
  ticker: "UNOMINDA",
  status: "OPEN",
  direction: "LONG",
  currency: "INR",
  currentPrice: 1400,
  buyPrice: 1437.16,
  projectedStop: 1337.95,
  effectiveTrailingStop: 1363.24,
  projectedTarget: 1635.58,
  remainingQuantity: 210,
  daysRemaining: 0,
  progressState: "ON_TRACK",
  risk: { state: "NORMAL", recommendation: "STAY", reasons: [], coverageWarning: null, newsAdjustment: 0 },
  revisedPlan: {
    action: "FOLLOW_ORIGINAL",
    protectiveStop: 1363.24,
    revisedTarget: 1635.58,
    historicalMedianTarget: 1377.1,
    historicalTarget: 1382.1,
    historicalDaysToPeak: 4,
    historicalTypicalPullbackPct: -3.2,
    historicalTypicalPullbackPrice: 1276.65,
    sixMonthReturnPct: 18,
    historicalSampleSize: 20,
  },
  ...overrides,
});

describe("buildTradeRiskWatch", () => {
  it("returns null for closed trades", () => {
    expect(buildTradeRiskWatch(base({ status: "CLOSED" }))).toBeNull();
  });

  it("offers balanced recovery hold vs risk-cap options when stop breached but trend & news are intact", () => {
    const watch = buildTradeRiskWatch(base({
      currentPrice: 1319.3,
      progressState: "STOP_BREACHED",
      risk: { state: "RISK_OFF", recommendation: "EXIT", reasons: ["Stop breached."], coverageWarning: null, newsAdjustment: -0.8 },
      revisedPlan: {
        action: "EXIT",
        protectiveStop: 1363.24,
        revisedTarget: null,
        historicalMedianTarget: 1377.1,
        historicalTarget: 1382.1,
        historicalDaysToPeak: 4,
        historicalTypicalPullbackPct: -3.2,
        historicalTypicalPullbackPrice: 1276.65,
        sixMonthReturnPct: 18,
        historicalSampleSize: 20,
      },
    }));
    expect(watch?.level).toBe("BREACHED_INTACT");
    expect(watch?.badgeLabel).toBe("BELOW STOP · REVIEW");
    expect(watch?.expectedTargetText).toContain("1,377.10");
    expect(watch?.expectedTimingText).toBe("~4 sessions");
    expect(watch?.holdPath).toContain("not guaranteed");
    expect(watch?.holdPath).toContain("1,276.65");
    expect(watch?.requiredAction).not.toContain("Do not wait");
  });

  it("flags high risk when stop breached and 6M trend is negative", () => {
    const watch = buildTradeRiskWatch(base({
      currentPrice: 1319.3,
      progressState: "STOP_BREACHED",
      revisedPlan: {
        action: "EXIT",
        protectiveStop: 1363.24,
        revisedTarget: null,
        historicalMedianTarget: null,
        historicalTarget: null,
        historicalDaysToPeak: null,
        historicalTypicalPullbackPct: null,
        historicalTypicalPullbackPrice: null,
        sixMonthReturnPct: -12,
        historicalSampleSize: 0,
      },
    }));
    expect(watch?.level).toBe("BREACHED");
    expect(watch?.badgeLabel).toContain("HIGH RISK");
    expect(watch?.trendIntact).toBe(false);
  });

  it("warns when price is within 1.5% above the stop", () => {
    const watch = buildTradeRiskWatch(base({ currentPrice: 1370 }));
    expect(watch?.level).toBe("NEAR_STOP");
    expect(watch?.badgeLabel).toBe("NEAR STOP");
    expect(watch?.requiredAction).toContain("automatically");
  });

  it("reports SAFE cushion when price is comfortably above stop", () => {
    const watch = buildTradeRiskWatch(base({ currentPrice: 1480 }));
    expect(watch?.level).toBe("SAFE");
    expect(watch?.badgeLabel).toBe("PROTECTED");
    expect(watch?.headline).toContain("+8.6% above stop");
  });

  it("handles missing quote cleanly", () => {
    const watch = buildTradeRiskWatch(base({ currentPrice: null, progressState: "NO_QUOTE" }));
    expect(watch?.level).toBe("UNVERIFIED");
  });

  it("handles target reached runner extension", () => {
    const watch = buildTradeRiskWatch(base({
      currentPrice: 1650,
      progressState: "TARGET_REACHED",
      revisedPlan: {
        action: "EXTEND_RUNNER",
        protectiveStop: 1580,
        revisedTarget: 1750,
        historicalMedianTarget: null,
        historicalTarget: null,
        historicalDaysToPeak: null,
        historicalTypicalPullbackPct: null,
        historicalTypicalPullbackPrice: null,
        sixMonthReturnPct: 24,
        historicalSampleSize: 0,
      },
    }));
    expect(watch?.level).toBe("TARGET_HIT");
    expect(watch?.badgeLabel).toBe("RUNNER ACTIVE");
    expect(watch?.requiredAction).toContain("1,750.00");
  });
});

import { describe, expect, it } from "vitest";
import { applyCappedEntryCopy, type TopPickItem } from "@/lib/topPicks";
import type { CappedEntry } from "@/lib/cappedEntry";

const makePick = (overrides: Partial<TopPickItem> = {}): TopPickItem => ({
  assetId: "a1",
  ticker: "TEST",
  name: "Test Corp",
  exchange: "NSE",
  sector: "Industrials",
  category: "COILED_PULLBACK",
  categoryLabel: "Coiled Stage-2 Base",
  badgeTone: "cyan",
  score: 90,
  price: 1200,
  changePct: null,
  entryPrice: 1200,
  stopLoss: 1096.8,
  stopRiskPct: 8.6,
  targetPrice: 1283,
  exitRule: "Target zone 1283.00",
  holdingHorizon: "5–12 trading days",
  headline: "Resting tightly near 20-day average.",
  whyPicked: [
    "Quiet and unextended.",
    "Clean uptrend alignment.",
    "Tight risk-reward: clear protective stop 8.6% away gives room for a steady swing move without overpaying.",
  ],
  riskWatch: "old",
  metrics: { return5d: -2, return20d: 10, distanceSma20Pct: -0.8, distanceSma200Pct: 12, volumeRatio: 0.8 },
  ...overrides,
});

const makeCap = (overrides: Partial<CappedEntry> = {}): CappedEntry => ({
  state: "Extended · wait for retest",
  trigger: 1277.0,
  maximumEntry: 1180.12,
  stop: 1134.0,
  resistance: 1283.0,
  ask: 1210.0,
  quoteAt: "2026-12-22T06:01:25.000Z",
  audit: {
    policy: "capped-entry-v1",
    mode: "pullback",
    quoteAt: "2026-12-22T06:01:25.000Z",
    quoteSource: "BREEZE_LIVE",
    bid: 1209.5,
    ask: 1210.0,
    last: 1210.0,
    completedSession: "2026-12-21",
    estimatedRoundTripBps: 30,
    bars: [],
  },
  ...overrides,
});

describe("applyCappedEntryCopy", () => {
  it("synchronizes stop % in whyPicked and never asks user to manually recheck", () => {
    const pick = makePick();
    applyCappedEntryCopy(pick, makeCap(), "IN");
    expect(pick.stopRiskPct).toBeCloseTo(11.2, 1);
    expect(pick.whyPicked.join(" ")).not.toContain("8.6%");
    expect(pick.whyPicked.join(" ")).toContain("11.2%");
    expect(pick.riskWatch).not.toContain("Recheck");
    expect(pick.riskWatch).toContain("ask ₹1210.00 > max entry ₹1180.12");
  });

  it("reports verified inside-cap verdict cleanly for Entry zone", () => {
    const pick = makePick();
    applyCappedEntryCopy(pick, makeCap({ state: "Entry zone", ask: 1175.0 }), "IN");
    expect(pick.riskWatch).toContain("Verified inside cap: ask ₹1175.00 ≤ max entry ₹1180.12");
    expect(pick.riskWatch).not.toContain("Recheck");
  });

  it("does not blame missing resistance when Watch only still has prior target reference", () => {
    const pick = makePick({ ticker: "ACE", targetPrice: 1446.56 });
    applyCappedEntryCopy(
      pick,
      makeCap({ state: "Watch only", trigger: null, maximumEntry: null, stop: null, resistance: null, ask: null }),
      "IN",
    );
    expect(pick.whyPicked.join(" ")).not.toContain("No nearby overhead resistance peak");
    expect(pick.whyPicked.join(" ")).toContain("Entry cap paused");
    expect(pick.riskWatch).toContain("alerts you automatically");
  });
});

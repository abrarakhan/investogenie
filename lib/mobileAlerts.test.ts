import { describe, expect, it } from "vitest";
import { candidateAlertAllowed, coreRotationTransitionAlert, newsAlertAllowed, shouldSendTradeAlert, tradeAlertAllowed, tradeAlertSignature } from "@/lib/mobileAlerts";
import { DEFAULT_MOBILE_ALERT_PREFERENCES } from "@/lib/mobileAlertPreferences";
import type { SwingLedgerTrade } from "@/lib/swingTradeLedger";

const trade = (recommendation: "STAY" | "STAY_CAUTION" | "EXIT") => ({
  id: "trade-1",
  status: "OPEN",
  progress: { state: "ON_TRACK" },
  risk: { recommendation, state: recommendation === "EXIT" ? "RISK_OFF" : "CAUTION", reasons: ["Existing server reason"] },
}) as SwingLedgerTrade;

describe("mobile trade alert safety", () => {
  it("does not alert for the existing STAY state", () => {
    expect(tradeAlertSignature(trade("STAY"))).toBeNull();
  });

  it("alerts when the existing engine changes to caution or exit", () => {
    expect(tradeAlertSignature(trade("STAY_CAUTION"))).toContain("STAY_CAUTION");
    expect(tradeAlertSignature(trade("EXIT"))).toContain("EXIT");
  });

  it("suppresses an unchanged state signature", () => {
    const signature = tradeAlertSignature(trade("EXIT"))!;
    expect(shouldSendTradeAlert(signature, signature)).toBe(false);
    expect(shouldSendTradeAlert(null, signature)).toBe(true);
  });

  it("does not treat changing live-price explanation text as a new alert", () => {
    const first = trade("STAY_CAUTION");
    first.risk.reasons = ["The open trade is down 2.47% from its recorded buy price."];
    const second = trade("STAY_CAUTION");
    second.risk.reasons = ["The open trade is down 2.53% from its recorded buy price."];
    expect(tradeAlertSignature(first)).toBe(tradeAlertSignature(second));
  });

  it("keeps otherwise identical alerts separate for different trades", () => {
    const first = trade("STAY_CAUTION");
    const second = { ...trade("STAY_CAUTION"), id: "trade-2" } as SwingLedgerTrade;
    expect(tradeAlertSignature(first)).not.toBe(tradeAlertSignature(second));
  });
});

describe("per-user mobile alert preferences", () => {
  it("separates execution, Mid-Way and ledger delivery switches", () => {
    const preferences = {
      ...DEFAULT_MOBILE_ALERT_PREFERENCES,
      executionReady: false,
      midwaySetups: true,
      ledgerRiskAlerts: false,
    };
    expect(candidateAlertAllowed(preferences, { midway: false }, true)).toBe(false);
    expect(candidateAlertAllowed(preferences, { midway: true }, true)).toBe(true);
    expect(tradeAlertAllowed(preferences)).toBe(false);
  });

  it("mutes candidate delivery outside market hours when quiet hours are enabled", () => {
    const preferences = { ...DEFAULT_MOBILE_ALERT_PREFERENCES, quietHoursEnabled: true };
    expect(candidateAlertAllowed(preferences, { midway: false }, false)).toBe(false);
    expect(candidateAlertAllowed(preferences, { midway: false }, true)).toBe(true);
    // Risk alerts are controlled independently and remain available as critical alerts.
    expect(tradeAlertAllowed(preferences)).toBe(true);
  });

  it("gates high-impact news alerts by newsHighImpact and quietHoursEnabled", () => {
    expect(newsAlertAllowed({ ...DEFAULT_MOBILE_ALERT_PREFERENCES, newsHighImpact: false }, true)).toBe(false);
    expect(newsAlertAllowed({ ...DEFAULT_MOBILE_ALERT_PREFERENCES, newsHighImpact: true, quietHoursEnabled: false }, false)).toBe(true);
    expect(newsAlertAllowed({ ...DEFAULT_MOBILE_ALERT_PREFERENCES, newsHighImpact: true, quietHoursEnabled: true }, false)).toBe(false);
    expect(newsAlertAllowed({ ...DEFAULT_MOBILE_ALERT_PREFERENCES, newsHighImpact: true, quietHoursEnabled: true }, true)).toBe(true);
  });

  it("controls Tactical Radar and per-strategy top triggers independently", () => {
    const preferences = {
      ...DEFAULT_MOBILE_ALERT_PREFERENCES,
      executionReady: true,
      strongSwingReady: true,
      momentumV2Ready: false,
      trendContinuationReady: false,
      tacticalRadarNew: true,
    };
    expect(candidateAlertAllowed(preferences, { engine: "TACTICAL_RADAR" }, true)).toBe(true);
    expect(candidateAlertAllowed({ ...preferences, tacticalRadarNew: false }, { engine: "TACTICAL_RADAR" }, true)).toBe(false);
    expect(candidateAlertAllowed(preferences, { engine: "STRONG_SWING", midway: false }, true)).toBe(true);
    expect(candidateAlertAllowed(preferences, { engine: "MOMENTUM_IGNITION_V2", midway: false }, true)).toBe(false);
    expect(candidateAlertAllowed(preferences, { engine: "TREND_CONTINUATION", midway: false }, true)).toBe(false);
    expect(candidateAlertAllowed({ ...preferences, quietHoursEnabled: true }, { engine: "TACTICAL_RADAR" }, false)).toBe(false);
  });

  it("emits Core Rotation alerts only on DEPLOY_TOP_5 <-> CASH_SHIELD flips", () => {
    const base = {
      benchmarkTicker: "NIFTY",
      benchmarkClose: 24500,
      benchmarkSma50: 24627,
      picks: [{ ticker: "THELEELA" }, { ticker: "SBC" }],
    } as Parameters<typeof coreRotationTransitionAlert>[1];
    expect(coreRotationTransitionAlert("IN", { ...base, regime: "DEPLOY_TOP_5" }, null)).toBeNull();
    expect(coreRotationTransitionAlert("IN", { ...base, regime: "DEPLOY_TOP_5" }, "DEPLOY_TOP_5")).toBeNull();
    const toCash = coreRotationTransitionAlert("IN", { ...base, regime: "CASH_SHIELD" }, "DEPLOY_TOP_5");
    expect(toCash?.title).toContain("CASH SHIELD");
    expect(toCash?.body).toContain("24500.00");
    const toDeploy = coreRotationTransitionAlert("IN", { ...base, regime: "DEPLOY_TOP_5" }, "CASH_SHIELD");
    expect(toDeploy?.title).toContain("DEPLOY TOP 5");
    expect(toDeploy?.body).toContain("THELEELA, SBC");
  });
});

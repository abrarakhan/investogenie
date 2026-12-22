import type { TradePlanRevision } from "@/lib/analytics/tradePlanRevision";
import type { TradeRiskAssessment } from "@/lib/analytics/tradeRisk";

export type RiskWatchLevel =
  | "BREACHED"
  | "BREACHED_INTACT"
  | "NEAR_STOP"
  | "TARGET_HIT"
  | "ACTION_REQUIRED"
  | "CAUTION"
  | "UNVERIFIED"
  | "SAFE";

export interface TradeRiskWatch {
  level: RiskWatchLevel;
  badgeLabel: string;
  stopLevel: number | null;
  distanceToStopPct: number | null;
  headline: string;
  requiredAction: string;
  holdPath?: string | null;
  trendIntact?: boolean;
  expectedTargetText?: string | null;
  expectedTimingText?: string | null;
  downsideWatchText?: string | null;
  healthSummaryText?: string | null;
}

export interface TradeRiskWatchInput {
  ticker: string;
  status: "OPEN" | "CLOSED";
  direction?: "LONG" | "SHORT";
  currency: string;
  currentPrice: number | null;
  buyPrice?: number | null;
  projectedStop: number;
  effectiveTrailingStop: number | null;
  projectedTarget: number;
  remainingQuantity: number;
  daysRemaining?: number | null;
  progressState: string;
  risk: Pick<TradeRiskAssessment, "state" | "recommendation" | "reasons" | "coverageWarning"> & {
    newsAdjustment?: number | null;
  };
  revisedPlan: Pick<
    TradePlanRevision,
    | "action"
    | "protectiveStop"
    | "revisedTarget"
    | "historicalMedianTarget"
    | "historicalTarget"
    | "historicalDaysToPeak"
    | "historicalTypicalPullbackPct"
    | "historicalTypicalPullbackPrice"
    | "sixMonthReturnPct"
    | "historicalSampleSize"
  >;
}

function fmtPrice(value: number | null | undefined, currency: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const prefix = currency === "INR" ? "₹" : "$";
  return `${prefix}${value.toLocaleString(currency === "INR" ? "en-IN" : "en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function buildOutlookFields(input: TradeRiskWatchInput) {
  const plan = input.revisedPlan;
  const med = plan.historicalMedianTarget ?? null;
  const hi = plan.historicalTarget ?? null;
  let expectedTargetText: string | null = null;
  if (med && hi && Math.abs(med - hi) >= 0.5) {
    expectedTargetText = `${fmtPrice(med, input.currency)} – ${fmtPrice(hi, input.currency)}`;
  } else if (hi ?? med) {
    expectedTargetText = fmtPrice(hi ?? med, input.currency);
  } else if (plan.revisedTarget ?? input.projectedTarget) {
    expectedTargetText = fmtPrice(plan.revisedTarget ?? input.projectedTarget, input.currency);
  }

  const expectedTimingText = plan.historicalDaysToPeak
    ? `~${plan.historicalDaysToPeak} sessions`
    : (input.daysRemaining !== null && input.daysRemaining !== undefined && input.daysRemaining > 0)
      ? `${input.daysRemaining}d left in plan`
      : "Past initial window";

  const downsideWatchText = plan.historicalTypicalPullbackPrice
    ? `${fmtPrice(plan.historicalTypicalPullbackPrice, input.currency)}${plan.historicalTypicalPullbackPct != null ? ` (${plan.historicalTypicalPullbackPct.toFixed(1)}%)` : ""}`
    : fmtPrice(plan.protectiveStop ?? input.effectiveTrailingStop ?? input.projectedStop, input.currency);

  const newsAdj = input.risk.newsAdjustment ?? null;
  const trend6m = plan.sixMonthReturnPct ?? null;
  const newsLabel = newsAdj === null
    ? "News pending"
    : newsAdj <= -3.0
      ? `Weak (${newsAdj.toFixed(1)})`
      : newsAdj < 0
        ? `Mild (${newsAdj.toFixed(1)})`
        : newsAdj > 0
          ? `Positive (+${newsAdj.toFixed(1)})`
          : "Neutral (0.0)";
  const trendLabel = trend6m !== null
    ? `${trend6m >= 0 ? "+" : ""}${trend6m.toFixed(0)}% 6M`
    : null;
  const healthSummaryText = [trendLabel, newsLabel].filter(Boolean).join(" · ") || null;

  return { expectedTargetText, expectedTimingText, downsideWatchText, healthSummaryText };
}

/**
 * Pure single-source-of-truth Risk & Outlook summary for an open Trade Ledger position.
 * Keeps guidance calm, honest, and balanced: shows expected bounce/timing, downside watch,
 * trend/news health, and both risk-cap vs recovery-hold context instead of blindly screaming
 * to exit at any price when the broader stock trend and news remain intact.
 */
export function buildTradeRiskWatch(input: TradeRiskWatchInput): TradeRiskWatch | null {
  if (input.status !== "OPEN") return null;

  const isShort = input.direction === "SHORT";
  const stopLevel = input.revisedPlan.protectiveStop
    ?? input.effectiveTrailingStop
    ?? input.projectedStop;
  const qty = input.remainingQuantity;
  const qtyText = qty === 1 ? "1 share" : `${qty.toLocaleString("en-IN")} shares`;
  const stopText = fmtPrice(stopLevel, input.currency);
  const outlook = buildOutlookFields(input);

  const newsAdj = input.risk.newsAdjustment ?? 0;
  const severeNews = newsAdj <= -3.0 || input.risk.reasons.some((r) => r.toLowerCase().includes("severe"));
  const trend6m = input.revisedPlan.sixMonthReturnPct ?? null;
  const trendIntact = (trend6m !== null && trend6m >= 0) && !severeNews;

  const distanceToStopPct = input.currentPrice !== null && stopLevel !== null && stopLevel > 0
    ? Number((((isShort ? stopLevel - input.currentPrice : input.currentPrice - stopLevel) / stopLevel) * 100).toFixed(1))
    : null;

  if (input.currentPrice === null || input.progressState === "NO_QUOTE") {
    return {
      level: "UNVERIFIED",
      badgeLabel: "UNVERIFIED",
      stopLevel,
      distanceToStopPct: null,
      headline: `No live quote · invalidation at ${stopText}`,
      requiredAction: "Monitoring resumes automatically on the next verified quote.",
      trendIntact,
      ...outlook,
    };
  }

  const breached = input.progressState === "STOP_BREACHED"
    || input.progressState === "TRAIL_BREACHED"
    || (distanceToStopPct !== null && distanceToStopPct < 0);

  if (breached) {
    const gap = distanceToStopPct !== null ? ` (${distanceToStopPct.toFixed(1)}%)` : "";
    if (trendIntact) {
      const sampleCount = input.revisedPlan.historicalSampleSize || 0;
      const bounceNote = outlook.expectedTargetText
        ? `Past ${sampleCount > 0 ? `${sampleCount} ` : ""}similar dips bounced toward ${outlook.expectedTargetText} in ${outlook.expectedTimingText}`
        : "Broader uptrend remains intact";
      const floorNote = input.revisedPlan.historicalTypicalPullbackPrice
        ? ` Re-assess if downside floor ${fmtPrice(input.revisedPlan.historicalTypicalPullbackPrice, input.currency)} breaks or news turns negative.`
        : " Re-assess if downside continues or company news turns negative.";
      return {
        level: "BREACHED_INTACT",
        badgeLabel: "BELOW STOP · REVIEW",
        stopLevel,
        distanceToStopPct,
        headline: `Below swing stop ${stopText}${gap} · trend & news still intact`,
        requiredAction: `Swing rule: reduce or exit ${qtyText} if you want to cap loss at the planned stop.`,
        holdPath: `Recovery hold: ${bounceNote} (not guaranteed).${floorNote}`,
        trendIntact: true,
        ...outlook,
      };
    }

    const label = input.progressState === "TRAIL_BREACHED" ? "TRAIL BREACHED" : "STOP BREACHED";
    return {
      level: "BREACHED",
      badgeLabel: `${label} · HIGH RISK`,
      stopLevel,
      distanceToStopPct,
      headline: `Below stop ${stopText}${gap} with weak trend or adverse news`,
      requiredAction: `Risk rule: reduce or exit ${qtyText} to protect capital — both price and trend/news health are weak.`,
      holdPath: outlook.expectedTargetText
        ? `Reference rebound zone if still holding: ${outlook.expectedTargetText} (${outlook.expectedTimingText}, not guaranteed). Downside watch: ${outlook.downsideWatchText}.`
        : null,
      trendIntact: false,
      ...outlook,
    };
  }

  if (input.progressState === "TARGET_REACHED") {
    const targetText = fmtPrice(input.revisedPlan.revisedTarget ?? input.projectedTarget, input.currency);
    return {
      level: "TARGET_HIT",
      badgeLabel: input.revisedPlan.action === "EXTEND_RUNNER" ? "RUNNER ACTIVE" : "TARGET HIT",
      stopLevel,
      distanceToStopPct,
      headline: input.revisedPlan.action === "EXTEND_RUNNER"
        ? `Target cleared · trailing stop ${stopText}`
        : `Planned target ${fmtPrice(input.projectedTarget, input.currency)} reached`,
      requiredAction: input.revisedPlan.action === "EXTEND_RUNNER"
        ? `Trail remaining ${qtyText} toward ${targetText} with protection at ${stopText}.`
        : `Review locking gains on remaining ${qtyText} at ${stopText}.`,
      trendIntact,
      ...outlook,
    };
  }

  if (input.revisedPlan.action === "EXIT" || input.risk.state === "RISK_OFF") {
    const reason = input.risk.reasons[0] ?? "Risk-off condition active.";
    return {
      level: trendIntact ? "CAUTION" : "ACTION_REQUIRED",
      badgeLabel: trendIntact ? "REVIEW EXIT" : "HIGH RISK",
      stopLevel,
      distanceToStopPct,
      headline: reason,
      requiredAction: trendIntact
        ? `Original swing window/rule triggered. Cap risk on ${qtyText} or monitor recovery toward ${outlook.expectedTargetText ?? "target"} with floor ${outlook.downsideWatchText}.`
        : `Consider reducing or exiting ${qtyText} to protect capital while trend/news remain weak.`,
      trendIntact,
      ...outlook,
    };
  }

  if (distanceToStopPct !== null && distanceToStopPct <= 1.5) {
    return {
      level: "NEAR_STOP",
      badgeLabel: "NEAR STOP",
      stopLevel,
      distanceToStopPct,
      headline: `Only +${distanceToStopPct.toFixed(1)}% above stop ${stopText}`,
      requiredAction: `Prepare your plan for ${qtyText} if ${stopText} breaks. App alerts you automatically on breach.`,
      trendIntact,
      ...outlook,
    };
  }

  if (input.risk.state === "CAUTION" || input.progressState === "WINDOW_EXPIRED") {
    const cushion = distanceToStopPct !== null ? ` · +${distanceToStopPct.toFixed(1)}% above stop` : "";
    return {
      level: "CAUTION",
      badgeLabel: "CAUTION",
      stopLevel,
      distanceToStopPct,
      headline: `Protect at ${stopText}${cushion}`,
      requiredAction: `Hold with watch on ${stopText}. ${input.risk.reasons[0] ?? "App continues monitoring automatically."}`,
      trendIntact,
      ...outlook,
    };
  }

  const cushion = distanceToStopPct !== null ? `+${distanceToStopPct.toFixed(1)}% above stop` : "active";
  return {
    level: "SAFE",
    badgeLabel: "PROTECTED",
    stopLevel,
    distanceToStopPct,
    headline: `Stop ${stopText} · ${cushion}`,
    requiredAction: `No action needed. App monitors ${stopText} and company news automatically.`,
    trendIntact,
    ...outlook,
  };
}

import type { TradePlanRevision } from "@/lib/analytics/tradePlanRevision";
import type { TradeRiskAssessment } from "@/lib/analytics/tradeRisk";

export type RiskWatchLevel =
  | "BREACHED"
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
}

export interface TradeRiskWatchInput {
  ticker: string;
  status: "OPEN" | "CLOSED";
  direction?: "LONG" | "SHORT";
  currency: string;
  currentPrice: number | null;
  projectedStop: number;
  effectiveTrailingStop: number | null;
  projectedTarget: number;
  remainingQuantity: number;
  progressState: string;
  risk: Pick<TradeRiskAssessment, "state" | "recommendation" | "reasons" | "coverageWarning">;
  revisedPlan: Pick<TradePlanRevision, "action" | "protectiveStop" | "revisedTarget">;
}

function fmtPrice(value: number | null, currency: string): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const prefix = currency === "INR" ? "₹" : "$";
  return `${prefix}${value.toFixed(2)}`;
}

/**
 * Pure single-source-of-truth Risk Watch summary for an open Trade Ledger position.
 * Converts stop distance, live state, risk overlay, and revised plan into one clear
 * status badge, invalidation headline, and required action so the user never has to
 * manually compare live quotes against stop/target levels.
 */
export function buildTradeRiskWatch(input: TradeRiskWatchInput): TradeRiskWatch | null {
  if (input.status !== "OPEN") return null;

  const isShort = input.direction === "SHORT";
  const stopLevel = input.revisedPlan.protectiveStop
    ?? input.effectiveTrailingStop
    ?? input.projectedStop;
  const qty = input.remainingQuantity;
  const qtyText = qty === 1 ? "1 share" : `${qty} shares`;
  const stopText = fmtPrice(stopLevel, input.currency);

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
      requiredAction: "Monitoring paused until the next verified quote arrives. App alerts you automatically when live monitoring resumes and any level triggers.",
    };
  }

  if (input.progressState === "STOP_BREACHED" || input.progressState === "TRAIL_BREACHED" || (distanceToStopPct !== null && distanceToStopPct < 0)) {
    const label = input.progressState === "TRAIL_BREACHED" ? "TRAIL BREACHED" : "STOP BREACHED";
    const gap = distanceToStopPct !== null ? ` (${distanceToStopPct.toFixed(1)}% vs stop)` : "";
    return {
      level: "BREACHED",
      badgeLabel: label,
      stopLevel,
      distanceToStopPct,
      headline: `Invalidated at ${stopText}${gap}`,
      requiredAction: input.revisedPlan.action === "EXIT"
        ? `Exit remaining ${qtyText} at the next executable market price. Do not wait for the old target.`
        : `Original stop was breached. Manage remaining ${qtyText} strictly at protection ${stopText} per the revised plan below.`,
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
        ? `Trail remaining ${qtyText} toward ${targetText} and protect profits at ${stopText}.`
        : `Review realizing or locking gains on remaining ${qtyText} at ${stopText}.`,
    };
  }

  if (input.revisedPlan.action === "EXIT" || input.risk.state === "RISK_OFF") {
    const reason = input.risk.reasons[0] ?? "Risk-off condition triggered.";
    return {
      level: "ACTION_REQUIRED",
      badgeLabel: "EXIT ACTION",
      stopLevel,
      distanceToStopPct,
      headline: `${reason}`,
      requiredAction: `Exit remaining ${qtyText} per the live risk rule. Do not wait for the frozen target.`,
    };
  }

  if (distanceToStopPct !== null && distanceToStopPct <= 1.5) {
    return {
      level: "NEAR_STOP",
      badgeLabel: "NEAR STOP",
      stopLevel,
      distanceToStopPct,
      headline: `Only +${distanceToStopPct.toFixed(1)}% above invalidation ${stopText}`,
      requiredAction: `Prepare to exit remaining ${qtyText} if ${stopText} breaks. App alerts you automatically on breach.`,
    };
  }

  if (input.risk.state === "CAUTION" || input.progressState === "WINDOW_EXPIRED") {
    const cushion = distanceToStopPct !== null ? ` · +${distanceToStopPct.toFixed(1)}% cushion` : "";
    const reason = input.risk.reasons[0] ?? "Caution condition active.";
    return {
      level: "CAUTION",
      badgeLabel: "CAUTION",
      stopLevel,
      distanceToStopPct,
      headline: `Protect at ${stopText}${cushion}`,
      requiredAction: `${reason} App continues monitoring ${stopText} automatically.`,
    };
  }

  const cushion = distanceToStopPct !== null ? `+${distanceToStopPct.toFixed(1)}% above stop` : "active";
  return {
    level: "SAFE",
    badgeLabel: "PROTECTED",
    stopLevel,
    distanceToStopPct,
    headline: `Invalidation ${stopText} · ${cushion}`,
    requiredAction: `No action needed. App monitors ${stopText} and adverse news automatically and alerts you if anything changes.`,
  };
}

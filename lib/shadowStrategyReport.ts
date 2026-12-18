import "server-only";
import { query } from "@/lib/db";
import type { MarketId } from "@/lib/types";

export interface ShadowArmMetrics {
  cohort_trades: number;
  portfolio_trades: number;
  completed_trades?: number;
  portfolio_return_pct: number;
  max_drawdown_pct: number;
  avg_exposure_pct: number;
  win_rate_pct: number;
  profit_factor: number;
  avg_trade_ret_pct: number;
  avg_hold_days: number;
  right_censored_trades: number;
  cost_sensitivity?: Record<string, number>;
}

export interface ShadowPromotionGate {
  id: string;
  label: string;
  passed: boolean;
  current: string | number;
  required: string | number;
}

export interface ShadowStrategySnapshot {
  checkedAt: string;
  market: MarketId;
  reconciliation: {
    total_labeled_rows: number;
    entered_trades: number;
    strict_entries: number;
    right_censored_entered: number;
    mean_abs_parity_drift_pct: number | null;
    pit_mode: string;
  };
  full_sample_2x2: Record<string, ShadowArmMetrics>;
  oos_split: {
    total_dates: number;
    train_dates: number;
    purge_sessions: number;
    oos_dates: number;
    oos_start: string | null;
    oos_end: string | null;
  };
  oos_2x2: Record<string, ShadowArmMetrics>;
  promotion: {
    verdict: "READY_TO_PROMOTE" | "KEEP_IN_SHADOW";
    best_candidate_arm: string;
    gates_passed: number;
    gates_total: number;
    gates: ShadowPromotionGate[];
  };
}

export async function getShadowStrategyReport(market: MarketId): Promise<ShadowStrategySnapshot | null> {
  try {
    const rows = await query<{ checked_at: Date | string; shadow: Record<string, unknown> | null }>(
      `select checked_at, report_json->'shadow_strategy' as shadow
         from public.ml_readiness_checks
        where market = $1`,
      [market],
    );
    const row = rows[0];
    if (!row?.shadow || typeof row.shadow !== "object") return null;
    const s = row.shadow as Omit<ShadowStrategySnapshot, "checkedAt">;
    if (!s.promotion || !s.full_sample_2x2) return null;
    return {
      ...s,
      checkedAt: new Date(row.checked_at).toISOString(),
    };
  } catch (error) {
    if ((error as { code?: string })?.code === "42P01") return null;
    console.error("[shadow-strategy] failed to load shadow report:", error);
    return null;
  }
}

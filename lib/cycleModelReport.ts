import "server-only";
import { query } from "@/lib/db";
import type { MarketId } from "@/lib/types";

export interface CycleCandidate {
  asset_id: string;
  ticker: string;
  name: string;
  sector: string | null;
  asof_date: string;
  price: number;
  prev_high: number;
  sma20: number | null;
  sma50: number | null;
  sma200: number;
  dd_from_20d_high_pct: number;
  volume_dryup_ratio: number | null;
  rsi14: number | null;
  rsi2: number | null;
  ibs_close: number;
  deliv_pct: number | null;
  deliv_delta_10d: number | null;
  rebound_prob_pct: number;
  stop_price: number;
  target_price: number;
  historical: {
    events?: number;
    win_rate_pct?: number;
    median_bounce_pct?: number;
    p75_bounce_pct?: number;
    median_further_drop_pct?: number;
    median_days_to_peak?: number;
  };
}

export interface CycleModelReport {
  checkedAt: string;
  market: MarketId;
  assets_loaded: number;
  verdict: "VALIDATED_EDGE" | "RESEARCH_ONLY" | "INSUFFICIENT_DATA" | "INSUFFICIENT_OOS";
  samples: number;
  distinct_dates: number;
  date_range?: [string, string];
  base_win_rate_pct?: number;
  oos_samples?: number;
  oos_auc?: number | null;
  oos_brier?: number;
  oos_naive_brier?: number;
  top_quartile_win_pct?: number;
  bottom_quartile_win_pct?: number;
  top_quartile_avg_ret_pct?: number;
  bottom_quartile_avg_ret_pct?: number;
  top_feature_weights?: Array<{ feature: string; weight: number }>;
  live_scored_count?: number;
  candidates: CycleCandidate[];
}

export async function getCycleModelReport(market: MarketId): Promise<CycleModelReport | null> {
  try {
    const rows = await query<{ checked_at: Date | string; cycle: Record<string, unknown> | null }>(
      `select checked_at, report_json->'cycle_model' as cycle
         from public.ml_readiness_checks
        where market = $1`,
      [market],
    );
    const row = rows[0];
    if (!row?.cycle || typeof row.cycle !== "object") return null;
    const data = row.cycle as Omit<CycleModelReport, "checkedAt">;
    if (!data.verdict || !Array.isArray(data.candidates)) return null;
    return {
      ...data,
      checkedAt: new Date(row.checked_at).toISOString(),
    };
  } catch (error) {
    if ((error as { code?: string })?.code === "42P01") return null;
    console.error("[cycle-model] failed to load report:", error);
    return null;
  }
}

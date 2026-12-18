import type { MarketId } from "@/lib/types";

export type TacticalBucketKey = "NEAR_TRIGGER" | "MID_TREND_PULLBACK" | "OVERSOLD_SNAPBACK";
export type TacticalRiskTier = "MODERATE" | "HIGHER_MEAN_REVERSION";
export type TacticalMarketRegime =
  | "TREND_BREAKOUT"
  | "CHOPPY_ROTATION"
  | "SNAPBACK_REVERSAL"
  | "DEFENSIVE"
  | "UNVERIFIED";

export interface TacticalMarketContext {
  regime: TacticalMarketRegime;
  regimeLabel: string;
  summary: string;
  favoredBucket: TacticalBucketKey;
  benchmarkTicker: string;
  benchmarkPrice: number | null;
  benchmarkChangePct: number | null;
  benchmarkAboveSma50: boolean | null;
  advancers: number;
  decliners: number;
  breadthPct: number | null;
  asOfDate: string | null;
}

export interface TacticalCandidate {
  assetId: string;
  ticker: string;
  name: string;
  exchange: string;
  sector: string | null;
  bucket: TacticalBucketKey;
  riskTier: TacticalRiskTier;
  score: number;
  price: number;
  changePct: number | null;
  referenceEntry: number;
  invalidationStop: number;
  targetZone: number;
  riskPct: number;
  rsi14: number | null;
  atrPct: number | null;
  volumeRatio: number | null;
  return5d: number | null;
  return20d: number | null;
  distanceSma20Pct: number | null;
  distanceSma200Pct: number | null;
  engines: string[];
  confluenceCount: number;
  reason: string;
  newsNote: string | null;
  asOfDate: string | null;
}

export interface TacticalRadarResult {
  market: MarketId;
  generatedAt: string;
  context: TacticalMarketContext;
  buckets: Record<TacticalBucketKey, TacticalCandidate[]>;
  excludedCounts: {
    adverseNews: number;
    resultsBlackout: number;
  };
}

export const TACTICAL_BUCKET_META: Record<
  TacticalBucketKey,
  {
    label: string;
    shortLabel: string;
    riskLabel: string;
    riskTier: TacticalRiskTier;
    description: string;
  }
> = {
  NEAR_TRIGGER: {
    label: "Near-Trigger Breakouts",
    shortLabel: "Near-Trigger",
    riskLabel: "Moderate Risk",
    riskTier: "MODERATE",
    description:
      "Strong Swing setups 1-2 timing gates away, Momentum Ignition early-watch/pre-ignition names, Trend Continuation watches, and Swing breakouts ranked by multi-engine confluence.",
  },
  MID_TREND_PULLBACK: {
    label: "Coiled Stage-2 Pullbacks",
    shortLabel: "Coiled Pullbacks",
    riskLabel: "Moderate Risk",
    riskTier: "MODERATE",
    description:
      "Uptrend leaders (>SMA50 & SMA200) coiled tightly near SMA20 (-2% to +4.5%) with 5-day move <= 5% — catching bases before the retail spike.",
  },
  OVERSOLD_SNAPBACK: {
    label: "Uptrend Oversold Snapbacks",
    shortLabel: "Snapbacks",
    riskLabel: "High Win-Rate · Mean Reversion",
    riskTier: "HIGHER_MEAN_REVERSION",
    description:
      "Liquid stocks strictly above SMA200 experiencing a sharp 2–5 day dip (IBS <= 25% or RSI <= 42). Exits on bounce above prior session high (max 7d, -7% hard stop).",
  },
};

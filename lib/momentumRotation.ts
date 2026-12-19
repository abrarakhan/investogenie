import "server-only";
import { query } from "@/lib/db";
import type { MarketId } from "@/lib/types";

export interface MomentumRotationPick {
  assetId: string;
  ticker: string;
  name: string;
  exchange: string;
  sector: string | null;
  price: number;
  return60dPct: number;
  volatility20dPct: number;
  riskAdjScore: number;
  distanceSma20Pct: number;
  targetWeightPct: number;
}

export interface MomentumRotationSleeve {
  market: MarketId;
  asOfDate: string | null;
  benchmarkTicker: string;
  benchmarkClose: number | null;
  benchmarkSma50: number | null;
  regime: "DEPLOY_TOP_5" | "CASH_SHIELD" | "UNVERIFIED";
  rebalanceCadenceSessions: number;
  picks: MomentumRotationPick[];
}

const ROTATION_CACHE_TTL_MS = 30 * 60_000;
const rotationCache = new Map<MarketId, { at: number; data: MomentumRotationSleeve }>();
const rotationInflight = new Map<MarketId, Promise<MomentumRotationSleeve>>();

async function computeMomentumRotationSleeve(market: MarketId): Promise<MomentumRotationSleeve> {
  const exchangeFilter = market === "IN" ? "a.exchange = 'NSE'" : "a.country = 'US'";
  const country = market === "IN" ? "IN" : "US";
  const benchTickers = market === "IN" ? ["NIFTYBEES", "NIFTY"] : ["SPY"];
  const priceFloor = market === "IN" ? 50 : 5;
  const tradedValueFloor = market === "IN" ? 50_000_000 : 1_000_000;

  const [benchRows, latestTdRows] = await Promise.all([
    query<{ ticker: string; date: string; close: number; sma50: number | null }>(
      `with b as (
         select a.ticker, o.date::text as date, o.close::float as close,
                avg(o.close::float) over (partition by a.id order by o.date rows between 49 preceding and current row) as sma50,
                count(*) over (partition by a.id order by o.date rows between 49 preceding and current row) as cnt,
                row_number() over (partition by a.id order by o.date desc) as rn
           from public.daily_ohlcv o
           join public.assets a on a.id = o.asset_id
          where a.ticker = any($1::text[])
            and o.date >= current_date - interval '140 days'
       )
       select ticker, date, close, case when cnt >= 50 then sma50 else null end as sma50
         from b
        where rn = 1
        order by case when ticker = $2 then 0 else 1 end
        limit 1`,
      [benchTickers, benchTickers[0]],
    ).catch(() => []),
    query<{ dt: string | null }>(
      `select max(td.date)::text as dt
         from public.screener_technical_daily td
         join public.assets a on a.id = td.asset_id
        where a.country = $1
          and td.date >= current_date - interval '15 days'`,
      [country],
    ).catch(() => []),
  ]);

  const bench = benchRows[0] ?? null;
  const latestTdDate = latestTdRows[0]?.dt ?? null;
  const regime: MomentumRotationSleeve["regime"] =
    bench && bench.sma50 !== null
      ? bench.close > bench.sma50
        ? "DEPLOY_TOP_5"
        : "CASH_SHIELD"
      : "UNVERIFIED";

  // Two-step query: pre-filter the tiny Stage-2 candidate set via screener_technical_daily
  // FIRST, then pull only 95 days of OHLCV for those ~50-200 stocks instead of scanning
  // 560,000 rows with 8 window functions.
  const pickRows = latestTdDate
    ? await query<{
      asset_id: string;
      ticker: string;
      name: string | null;
      exchange: string;
      sector: string | null;
      asof: string;
      close: number;
      ret60_pct: number;
      vol20_pct: number;
      risk_adj: number;
      dist20_pct: number;
    }>(
      `with eligible as (
         select td.asset_id, a.ticker, a.name, a.exchange, a.sector, td.date,
                td.close::float as close, td.distance_sma_20_pct::float as dist20_pct
           from public.screener_technical_daily td
           join public.assets a on a.id = td.asset_id
           left join public.daily_ohlcv o on o.asset_id = td.asset_id and o.date = td.date
          where td.date = $1::date
            and ${exchangeFilter}
            and a.is_active = true
            and td.close >= $2
            and td.distance_sma_20_pct between -2.0 and 15.0
            and td.distance_sma_50_pct > 0
            and td.distance_sma_200_pct > 0
            and td.distance_sma_50_pct < td.distance_sma_200_pct
            and coalesce(td.return_20d, 0) > 0
            and coalesce(o.close * o.volume, 0) >= $3
            and a.ticker not like '%BEES%'
            and a.ticker not like '%ETF%'
       ), bars as (
         select o.asset_id, o.date, o.close::float as close,
                lag(o.close::float) over (partition by o.asset_id order by o.date) as prev_close,
                row_number() over (partition by o.asset_id order by o.date desc) as rn
           from public.daily_ohlcv o
           join eligible e on e.asset_id = o.asset_id
          where o.date <= $1::date
            and o.date >= $1::date - interval '115 days'
            and o.close > 0
       ), stats as (
         select asset_id,
                max(case when rn = 1 then close end) as last_close,
                max(case when rn = 61 then close end) as close_60d,
                max(abs(close / nullif(prev_close, 0) - 1.0)) filter (where rn <= 61 and prev_close > 0) as max_1d_jump,
                stddev_samp((close / nullif(prev_close, 0)) - 1.0) filter (where rn <= 20 and prev_close > 0) * 100.0 as vol20_pct
           from bars
          where rn <= 61
          group by asset_id
       )
       select e.asset_id::text, e.ticker, e.name, e.exchange, e.sector, e.date::text as asof,
              s.last_close as close,
              ((s.last_close / nullif(s.close_60d, 0)) - 1.0) * 100.0 as ret60_pct,
              s.vol20_pct,
              (((s.last_close / nullif(s.close_60d, 0)) - 1.0) * 100.0) / nullif(s.vol20_pct, 0) as risk_adj,
              e.dist20_pct
         from eligible e
         join stats s on s.asset_id = e.asset_id
        where s.close_60d > 0
          and s.vol20_pct > 0.2
          and coalesce(s.max_1d_jump, 0) <= 0.35
          and ((s.last_close / s.close_60d) - 1.0) > 0.05
        order by risk_adj desc
        limit 5`,
      [latestTdDate, priceFloor, tradedValueFloor],
    ).catch((err) => {
      console.error("[momentum-rotation] query failed:", err);
      return [];
    })
    : [];

  const weight = pickRows.length > 0 && regime === "DEPLOY_TOP_5"
    ? Math.round((100 / pickRows.length) * 10) / 10
    : 0;

  return {
    market,
    asOfDate: pickRows[0]?.asof ?? bench?.date ?? null,
    benchmarkTicker: bench?.ticker ?? benchTickers[0],
    benchmarkClose: bench ? Math.round(bench.close * 100) / 100 : null,
    benchmarkSma50: bench?.sma50 ? Math.round(bench.sma50 * 100) / 100 : null,
    regime,
    rebalanceCadenceSessions: 10,
    picks: pickRows.map((r) => ({
      assetId: r.asset_id,
      ticker: r.ticker,
      name: r.name ?? r.ticker,
      exchange: r.exchange,
      sector: r.sector,
      price: Math.round(r.close * 100) / 100,
      return60dPct: Math.round(r.ret60_pct * 10) / 10,
      volatility20dPct: Math.round(r.vol20_pct * 100) / 100,
      riskAdjScore: Math.round(r.risk_adj * 10) / 10,
      distanceSma20Pct: Math.round(r.dist20_pct * 10) / 10,
      targetWeightPct: weight,
    })),
  };
}

export async function getMomentumRotationSleeve(market: MarketId): Promise<MomentumRotationSleeve> {
  const cached = rotationCache.get(market);
  if (cached && Date.now() - cached.at < ROTATION_CACHE_TTL_MS) {
    return cached.data;
  }
  const existing = rotationInflight.get(market);
  if (existing) return existing;
  const pending = computeMomentumRotationSleeve(market)
    .then((data) => {
      rotationCache.set(market, { at: Date.now(), data });
      return data;
    })
    .finally(() => {
      rotationInflight.delete(market);
    });
  rotationInflight.set(market, pending);
  return pending;
}

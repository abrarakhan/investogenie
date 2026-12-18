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

export async function getMomentumRotationSleeve(market: MarketId): Promise<MomentumRotationSleeve> {
  const exchangeFilter = market === "IN" ? "a.exchange = 'NSE'" : "a.country = 'US'";
  const benchTickers = market === "IN" ? ["NIFTYBEES", "NIFTY"] : ["SPY"];
  const priceFloor = market === "IN" ? 50 : 5;
  const tradedValueFloor = market === "IN" ? 50_000_000 : 1_000_000;

  const benchRows = await query<{ ticker: string; date: string; close: number; sma50: number | null }>(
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
  ).catch(() => []);

  const bench = benchRows[0] ?? null;
  const regime: MomentumRotationSleeve["regime"] =
    bench && bench.sma50 !== null
      ? bench.close > bench.sma50
        ? "DEPLOY_TOP_5"
        : "CASH_SHIELD"
      : "UNVERIFIED";

  const pickRows = await query<{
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
    `with recent as (
       select o.asset_id, o.date, o.close::float as close, o.volume::float as volume,
              lag(o.close::float) over (partition by o.asset_id order by o.date) as prev_close,
              lag(o.close::float, 60) over (partition by o.asset_id order by o.date) as close_60d,
              avg(o.close::float) over (partition by o.asset_id order by o.date rows between 19 preceding and current row) as sma20,
              avg(o.close::float) over (partition by o.asset_id order by o.date rows between 49 preceding and current row) as sma50,
              avg(o.close::float) over (partition by o.asset_id order by o.date rows between 199 preceding and current row) as sma200,
              avg(o.close::float * o.volume::float) over (partition by o.asset_id order by o.date rows between 19 preceding and current row) as avg_val20,
              count(*) over (partition by o.asset_id order by o.date rows between 199 preceding and current row) as cnt200,
              row_number() over (partition by o.asset_id order by o.date desc) as rn
         from public.daily_ohlcv o
         join public.assets a on a.id = o.asset_id
        where ${exchangeFilter}
          and a.is_active = true
          and o.date >= current_date - interval '330 days'
     ), vol as (
       select asset_id,
              stddev_samp((close / nullif(prev_close, 0)) - 1.0) * 100.0 as vol20_pct
         from recent
        where rn <= 20 and prev_close > 0
        group by asset_id
     ), latest as (
       select r.asset_id, a.ticker, a.name, a.exchange, a.sector, r.date::text as asof,
              r.close,
              ((r.close / nullif(r.close_60d, 0)) - 1.0) * 100.0 as ret60_pct,
              v.vol20_pct,
              (((r.close / nullif(r.close_60d, 0)) - 1.0) * 100.0) / nullif(v.vol20_pct, 0) as risk_adj,
              ((r.close / nullif(r.sma20, 0)) - 1.0) * 100.0 as dist20_pct
         from recent r
         join vol v on v.asset_id = r.asset_id
         join public.assets a on a.id = r.asset_id
        where r.rn = 1
          and r.cnt200 >= 200
          and r.close >= $1
          and r.avg_val20 >= $2
          and r.close > r.sma50
          and r.sma50 > r.sma200
          and r.close <= r.sma20 * 1.15
          and r.close_60d > 0
          and ((r.close / r.close_60d) - 1.0) > 0.05
          and v.vol20_pct > 0.2
          and a.ticker not like '%BEES%'
          and a.ticker not like '%ETF%'
     )
     select * from latest
      order by risk_adj desc
      limit 5`,
    [priceFloor, tradedValueFloor],
  ).catch(() => []);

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

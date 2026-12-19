import { query } from "@/lib/db";
import { latestExpectedSessionDate, isMarketOpenNow, zonedMarketClock } from "@/lib/market-calendar.mjs";
import { runPythonStrategyBatch } from "@/lib/pythonStrategyMath";
import type { MarketId } from "@/lib/types";

export interface EntrySetup {
  assetId: string;
  mode: "pullback" | "breakout";
  trigger?: number | null;
  stop?: number | null;
  setupReady?: boolean;
}

export interface CappedEntry {
  state: string;
  trigger: number | null;
  maximumEntry: number | null;
  stop: number | null;
  resistance: number | null;
  ask: number | null;
  quoteAt: string | null;
  audit: {
    policy: string;
    mode: EntrySetup["mode"];
    quoteAt: string | null;
    quoteSource: string | null;
    bid: number | null;
    ask: number | null;
    last: number | null;
    completedSession: string;
    estimatedRoundTripBps: number;
    bars: Bar[];
  };
}

interface Bar { high: number; low: number; close: number; date: string }
interface EntryData {
  asset_id: string;
  ask: number | null;
  bid: number | null;
  last: number | null;
  quote_date: string | null;
  quote_at: string | null;
  source: string | null;
  bars: Bar[];
}

export async function getCappedEntries(market: MarketId, setups: EntrySetup[]): Promise<CappedEntry[]> {
  if (!setups.length) return [];
  const now = new Date();
  const completed = latestExpectedSessionDate(market, now);
  const today = zonedMarketClock(market, now).date;
  const marketOpen = isMarketOpenNow(market, now);
  const rows = await query<EntryData>(
    `select a.id::text asset_id, q.best_ask::float ask, q.best_bid::float bid, q.price::float last,
            q.as_of::text quote_date, q.updated_at::text quote_at, q.source, h.bars
       from public.assets a
       left join public.latest_quotes q on q.asset_id=a.id
       cross join lateral (
         select coalesce(jsonb_agg(to_jsonb(x) order by x.date), '[]'::jsonb) bars
           from (
             select date, high, low, close from public.daily_ohlcv
              where asset_id=a.id and date <= $2::date and high > 0 and low > 0 and close > 0
              order by date desc limit 65
           ) x
       ) h
      where a.id=any($1::uuid[]) and a.country=$3`,
    [[...new Set(setups.map(({ assetId }) => assetId))], completed, market],
  );
  const byAsset = new Map(rows.map((row) => [row.asset_id, row]));
  const inputs = setups.map((setup) => {
    const row = byAsset.get(setup.assetId);
    const age = row?.quote_at ? now.getTime() - Date.parse(row.quote_at) : Infinity;
    const ask = row?.ask ?? 0;
    const bid = row?.bid ?? 0;
    const verified = marketOpen && row?.source === "BREEZE_LIVE" && row.quote_date === today
      && age >= 0 && age <= 5 * 60_000 && bid > 0 && ask >= bid && (ask - bid) / ask <= 0.0075
      && (row.last ?? 0) > 0 && row.bars.at(-1)?.date === completed;
    return { ...setup, ask, last: row?.last ?? 0, verified, bars: row?.bars ?? [] };
  });
  const results = await runPythonStrategyBatch<(typeof inputs)[number], Omit<CappedEntry, "ask" | "quoteAt" | "audit">>("capped_entry", inputs);
  return results.map((result, i) => {
    const input = inputs[i];
    const quote = byAsset.get(input.assetId);
    return {
      ...result,
      ask: input.verified ? input.ask : null,
      quoteAt: quote?.quote_at ?? null,
      audit: {
        policy: "capped-entry-v1",
        mode: input.mode,
        quoteAt: quote?.quote_at ?? null,
        quoteSource: quote?.source ?? null,
        bid: quote?.bid ?? null,
        ask: quote?.ask ?? null,
        last: quote?.last ?? null,
        completedSession: completed,
        estimatedRoundTripBps: 30,
        bars: input.bars,
      },
    };
  });
}

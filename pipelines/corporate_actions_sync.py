#!/usr/bin/env python3
"""Refresh split / bonus events (share-count changes) for Indian stocks.

Yahoo reports every share-count change as a "stock split" with a ratio: 2.0 = 2:1 split,
1.25 = 5:4 bonus, 0.1 = 1:10 consolidation. For each action, we compare our stored
`daily_ohlcv` close ratio across the ex-date against Yahoo's split-adjusted `Close` ratio
(ratio-of-ratios) to store a decisive `bars_verdict` ('UNADJUSTED', 'ADJUSTED', 'AMBIGUOUS'),
enabling exact adjustment even for small ratios (<1.16x like 1.05x or 1.125x).
"""

from __future__ import annotations

import argparse
import math
import os
import sys
import time
from datetime import date, timedelta
from typing import Any

import pandas as pd
import psycopg2
from psycopg2.extras import execute_values
import yfinance as yf

from india_quotes_sync import DEFAULT_DATABASE_URL, SUFFIX, load_assets

SOURCE = "YAHOO_FINANCE_SPLITS"
MIN_RATIO = 0.01
MAX_RATIO = 1000.0
VERDICT_MAX_LOG_DIST = 0.03
VERDICT_MIN_MARGIN = 0.015


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL", DEFAULT_DATABASE_URL))
    parser.add_argument("--exchange", choices=["ALL", *sorted(SUFFIX)], default="ALL")
    parser.add_argument("--scope", choices=["nightly", "full"], default="nightly")
    parser.add_argument("--unchecked-limit", type=int, default=300)
    parser.add_argument("--limit", type=int)
    parser.add_argument("--batch-size", type=int, default=50)
    parser.add_argument("--sleep", type=float, default=0.5)
    parser.add_argument("--retries", type=int, default=2)
    parser.add_argument("--years", type=int, default=3, help="how far back to keep ex-dates (history lookback is ~600 bars)")
    parser.add_argument("--dry-run", action="store_true")
    return parser.parse_args()


def classify_action_verdict(
    share_ratio: float,
    our_pre: float | None,
    our_post: float | None,
    yahoo_pre: float | None,
    yahoo_post: float | None,
) -> str | None:
    """Compare stored close ratio vs Yahoo's split-adjusted close ratio across an ex-date.

    discrepancy = (our_pre / our_post) / (yahoo_pre / yahoo_post)
      - ~1.00       -> our bars are already adjusted ('ADJUSTED')
      - ~share_ratio -> our bars still carry the unadjusted drop ('UNADJUSTED')
      - neither     -> 'AMBIGUOUS'

    Cancels out both the normal ex-date market move and any subsequent splits/bonuses.
    """
    if not all(v is not None and math.isfinite(v) and v > 0 for v in (share_ratio, our_pre, our_post, yahoo_pre, yahoo_post)):
        return None
    if share_ratio == 1.0:
        return None
    discrepancy = (our_pre / our_post) / (yahoo_pre / yahoo_post)
    if discrepancy <= 0 or not math.isfinite(discrepancy):
        return None
    dist_unadjusted = abs(math.log(discrepancy / share_ratio))
    dist_adjusted = abs(math.log(discrepancy))
    best = min(dist_unadjusted, dist_adjusted)
    if best > VERDICT_MAX_LOG_DIST or abs(dist_unadjusted - dist_adjusted) < VERDICT_MIN_MARGIN:
        return "AMBIGUOUS"
    return "UNADJUSTED" if dist_unadjusted < dist_adjusted else "ADJUSTED"


def split_rows(asset_id: str, splits: "pd.Series", since: date) -> list[tuple[str, date, float, str]]:
    """Turn a Yahoo 'Stock Splits' series into (asset_id, ex_date, share_ratio, source) rows."""
    rows: list[tuple[str, date, float, str]] = []
    for stamp, value in splits.items():
        try:
            ratio = float(value)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(ratio) or ratio <= 0 or ratio == 1.0:
            continue  # the column is 0 on days without an action
        if not (MIN_RATIO <= ratio <= MAX_RATIO):
            continue
        ex_date = stamp.date() if hasattr(stamp, "date") else stamp
        if ex_date < since:
            continue
        rows.append((asset_id, ex_date, round(ratio, 6), SOURCE))
    return rows


def _extract_yahoo_closes(section: "pd.DataFrame") -> dict[date, float]:
    if "Close" not in section:
        return {}
    out: dict[date, float] = {}
    for stamp, val in section["Close"].dropna().items():
        try:
            fval = float(val)
        except (TypeError, ValueError):
            continue
        if math.isfinite(fval) and fval > 0:
            dt = stamp.date() if hasattr(stamp, "date") else stamp
            out[dt] = fval
    return out


def fetch_batch(
    assets: list, exchange: str, retries: int, since: date, years: int
) -> tuple[dict[str, list[tuple]], dict[str, dict[date, float]]] | None:
    """Return ({asset_id: rows}, {asset_id: {date: yahoo_close}}) for a batch, or None on failure."""
    symbols = [f"{asset.ticker}.{SUFFIX[exchange]}" for asset in assets]
    last_error: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            frame = yf.download(
                tickers=symbols,
                period=f"{years}y",
                interval="1d",
                group_by="ticker",
                auto_adjust=False,
                actions=True,
                progress=False,
                threads=True,
                timeout=45,
            )
            out: dict[str, list[tuple]] = {}
            closes: dict[str, dict[date, float]] = {}
            if not isinstance(frame.columns, pd.MultiIndex):
                if len(assets) == 1 and {"Stock Splits", "Close"}.issubset(frame.columns) and not frame["Close"].dropna().empty:
                    aid = assets[0].asset_id
                    out[aid] = split_rows(aid, frame["Stock Splits"], since)
                    if out[aid]:
                        closes[aid] = _extract_yahoo_closes(frame)
                return out, closes
            available = set(frame.columns.get_level_values(0))
            for asset, symbol in zip(assets, symbols):
                if symbol not in available:
                    continue
                section = frame[symbol]
                if not {"Stock Splits", "Close"}.issubset(section.columns) or section["Close"].dropna().empty:
                    continue
                rows = split_rows(asset.asset_id, section["Stock Splits"].dropna(), since)
                out[asset.asset_id] = rows
                if rows:
                    closes[asset.asset_id] = _extract_yahoo_closes(section)
            return out, closes
        except Exception as exc:  # noqa: BLE001 - network/provider errors are retried, then reported
            last_error = exc
            time.sleep(min(2.0 * attempt, 5.0))
    print(f"  batch failed after {retries} attempt(s): {last_error}", file=sys.stderr)
    return None


def resolve_verdicts(
    conn,
    raw_rows: list[tuple[str, date, float, str]],
    yahoo_closes: dict[str, dict[date, float]],
) -> list[tuple[str, date, float, str, str | None]]:
    """Attach ratio-of-ratios `bars_verdict` to each action row using our stored daily_ohlcv closes."""
    if not raw_rows:
        return []
    asset_ids = list({r[0] for r in raw_rows})
    min_ex = min(r[1] for r in raw_rows) - timedelta(days=14)
    max_ex = max(r[1] for r in raw_rows) + timedelta(days=7)
    our_closes: dict[str, list[tuple[date, float]]] = {}
    with conn.cursor() as cur:
        cur.execute(
            """
            select asset_id::text, date, close::float
              from public.daily_ohlcv
             where asset_id = any(%s::uuid[])
               and date between %s::date and %s::date
             order by asset_id, date asc
            """,
            (asset_ids, min_ex, max_ex),
        )
        for aid, dt, close in cur.fetchall():
            our_closes.setdefault(aid, []).append((dt, float(close)))

    enriched: list[tuple[str, date, float, str, str | None]] = []
    for aid, ex_date, ratio, source in raw_rows:
        bars = our_closes.get(aid, [])
        y_map = yahoo_closes.get(aid, {})
        verdict: str | None = None
        if bars and y_map:
            pre_bars = [b for b in bars if b[0] < ex_date and b[0] in y_map]
            post_bars = [b for b in bars if b[0] >= ex_date and b[0] in y_map]
            if pre_bars and post_bars:
                pre_dt, our_pre = pre_bars[-1]
                post_dt, our_post = post_bars[0]
                verdict = classify_action_verdict(
                    ratio, our_pre, our_post, y_map.get(pre_dt), y_map.get(post_dt)
                )
        enriched.append((aid, ex_date, ratio, source, verdict))
    return enriched


def upsert(conn, rows: list[tuple]) -> int:
    if not rows:
        return 0
    with conn.cursor() as cur:
        execute_values(
            cur,
            """
            insert into public.corporate_actions (asset_id, ex_date, share_ratio, source, bars_verdict, bars_verdict_checked_at)
            values %s
            on conflict (asset_id, ex_date) do update set
              share_ratio = excluded.share_ratio,
              source = excluded.source,
              bars_verdict = coalesce(excluded.bars_verdict, public.corporate_actions.bars_verdict),
              bars_verdict_checked_at = case when excluded.bars_verdict is not null then now() else public.corporate_actions.bars_verdict_checked_at end,
              fetched_at = now()
            """,
            [
                (r[0], r[1], r[2], r[3], r[4] if len(r) > 4 else None, "now()" if (len(r) > 4 and r[4] is not None) else None)
                for r in rows
            ],
            template="(%s, %s, %s, %s, %s, %s::timestamptz)",
            page_size=500,
        )
    conn.commit()
    return len(rows)


SUSPECT_LOOKBACK_DAYS = 400
SUSPECT_DROP_RATIO = 0.55  # matches the engine's split-drop heuristic


def load_unchecked_assets(conn, exchange: str, limit: int, exclude_ids: set[str]) -> list:
    """Load active stocks on `exchange` whose corporate actions have never been checked.

    Stocks with a recent unexplained one-day drop (probable split/bonus) come first, so a fresh
    event is not left waiting behind a fixed alphabetical catch-up."""
    if limit <= 0:
        return []
    from india_quotes_sync import Asset

    with conn.cursor() as cur:
        cur.execute(
            """
            with unchecked as (
              select a.id, a.ticker, a.corporate_actions_attempted_at as attempted_at
                from public.assets a
               where a.country = 'IN'
                 and a.exchange = %s
                 and a.asset_class = 'STOCK'
                 and a.is_active
                 and a.corporate_actions_checked_at is null
                 and (a.corporate_actions_attempted_at is null
                      or a.corporate_actions_attempted_at < now() - interval '1 day')
                 and exists (select 1 from public.daily_ohlcv o where o.asset_id = a.id)
            ), moves as (
              select o.asset_id, o.date,
                     o.close / nullif(lag(o.close) over (partition by o.asset_id order by o.date), 0) as ratio
                from public.daily_ohlcv o
                join unchecked u on u.id = o.asset_id
               where o.date >= current_date - %s::int
            ), suspect as (
              -- one-day drops of 45%%+ that no stored action explains: probable splits/bonuses
              select distinct m.asset_id
                from moves m
               where m.ratio <= %s
                 and not exists (
                   select 1 from public.corporate_actions c
                    where c.asset_id = m.asset_id
                      and c.ex_date between m.date - 5 and m.date + 5)
            ), needs_verdict as (
              -- recent actions with bars on both sides of the ex-date but no stored verdict yet
              select distinct c.asset_id
                from public.corporate_actions c
                join unchecked u on u.id = c.asset_id
               where c.bars_verdict is null
                 and c.ex_date >= current_date - %s::int
                 and exists (select 1 from public.daily_ohlcv o
                              where o.asset_id = c.asset_id and o.date < c.ex_date)
            )
            select u.id::text, u.ticker
              from unchecked u
              left join suspect s on s.asset_id = u.id
              left join needs_verdict nv on nv.asset_id = u.id
             order by (s.asset_id is not null or nv.asset_id is not null) desc,
                      u.attempted_at nulls first, u.ticker asc
             limit %s
            """,
            (exchange, SUSPECT_LOOKBACK_DAYS, SUSPECT_DROP_RATIO, SUSPECT_LOOKBACK_DAYS, limit + len(exclude_ids)),
        )
        out = []
        for aid, ticker in cur.fetchall():
            if aid in exclude_ids:
                continue
            out.append(Asset(asset_id=aid, ticker=ticker, previous_close=None))
            if len(out) >= limit:
                break
        return out


def record_asset_attempts(conn, batch: list, found: dict) -> None:
    with conn.cursor() as cur:
        cur.execute(
            """update public.assets
                  set corporate_actions_attempted_at = now(),
                      corporate_actions_checked_at = case when id = any(%s::uuid[])
                        then now() else corporate_actions_checked_at end
                where id = any(%s::uuid[])""",
            (list(found), [asset.asset_id for asset in batch]),
        )
    conn.commit()


def main() -> None:
    args = parse_args()
    since = date.today() - timedelta(days=366 * max(1, args.years))
    exchanges = sorted(SUFFIX) if args.exchange == "ALL" else [args.exchange]
    conn = psycopg2.connect(args.database_url)
    scanned = batches_failed = batches = written = 0
    try:
        for exchange in exchanges:
            if args.scope == "full":
                assets = load_assets(conn, exchange, args.limit, priority_only=False, include_breeze=True)
                label = "active (full weekly)"
            else:
                priority = load_assets(conn, exchange, args.limit, priority_only=True, include_breeze=True)
                unchecked = load_unchecked_assets(
                    conn, exchange, max(0, args.unchecked_limit), {a.asset_id for a in priority}
                )
                assets = priority + unchecked
                label = f"priority ({len(priority)}) + unchecked ({len(unchecked)})"
            print(f"{exchange}: {len(assets)} {label} stocks, ex-dates since {since}")
            for start in range(0, len(assets), args.batch_size):
                batch = assets[start : start + args.batch_size]
                batches += 1
                fetched = fetch_batch(batch, exchange, max(1, args.retries), since, args.years)
                if not fetched or not fetched[0]:
                    batches_failed += 1
                else:
                    found, y_closes = fetched
                    scanned += len(found)
                    raw_rows = [row for rows_ in found.values() for row in rows_]
                    rows = resolve_verdicts(conn, raw_rows, y_closes)
                    if not args.dry_run:
                        written += upsert(conn, rows)
                    for row in rows:
                        print(f"  {exchange} {row[0][:8]} ex={row[1]} ratio={row[2]} verdict={row[4]}")
                if not args.dry_run and fetched is not None:
                    record_asset_attempts(conn, batch, fetched[0])
                if args.sleep > 0:
                    time.sleep(args.sleep)
    finally:
        conn.close()
    print(f"corporate actions sync complete: stocks_checked={scanned} actions_written={written} "
          f"batches={batches} batches_failed={batches_failed}")
    # Fail the run (so the scheduler retries) only when nothing at all could be fetched.
    if batches and batches_failed == batches:
        sys.exit(1)


if __name__ == "__main__":
    main()

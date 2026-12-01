#!/usr/bin/env python3
"""Refresh split / bonus events (share-count changes) for the Indian stocks the app acts on.

Yahoo reports every share-count change as a "stock split" with a ratio: 2.0 = 2:1 split,
1.25 = 5:4 bonus, 0.1 = 1:10 consolidation. The rows land in public.corporate_actions and are used by
pipelines/strategy_math/historical_path.py to put stored price history on one scale. Only the priority
set (open trades, signals, live targets) is refreshed; that is the set the historical-path profiles are
computed for.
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


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL", DEFAULT_DATABASE_URL))
    parser.add_argument("--exchange", choices=["ALL", *sorted(SUFFIX)], default="ALL")
    parser.add_argument("--limit", type=int)
    parser.add_argument("--batch-size", type=int, default=50)
    parser.add_argument("--sleep", type=float, default=0.5)
    parser.add_argument("--retries", type=int, default=2)
    parser.add_argument("--years", type=int, default=3, help="how far back to keep ex-dates (history lookback is ~600 bars)")
    parser.add_argument("--dry-run", action="store_true")
    return parser.parse_args()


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


def fetch_batch(assets: list, exchange: str, retries: int, since: date, years: int) -> dict[str, list[tuple]] | None:
    """Return {asset_id: rows} for a batch, or None when every attempt failed."""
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
            if not isinstance(frame.columns, pd.MultiIndex):
                if len(assets) == 1 and "Stock Splits" in frame:
                    out[assets[0].asset_id] = split_rows(assets[0].asset_id, frame["Stock Splits"], since)
                return out
            available = set(frame.columns.get_level_values(0))
            for asset, symbol in zip(assets, symbols):
                if symbol not in available:
                    continue
                section = frame[symbol]
                if "Stock Splits" not in section:
                    continue
                out[asset.asset_id] = split_rows(asset.asset_id, section["Stock Splits"].dropna(), since)
            return out
        except Exception as exc:  # noqa: BLE001 - network/provider errors are retried, then reported
            last_error = exc
            time.sleep(min(2.0 * attempt, 5.0))
    print(f"  batch failed after {retries} attempt(s): {last_error}", file=sys.stderr)
    return None


def upsert(conn, rows: list[tuple]) -> int:
    if not rows:
        return 0
    with conn.cursor() as cur:
        execute_values(
            cur,
            """
            insert into public.corporate_actions (asset_id, ex_date, share_ratio, source)
            values %s
            on conflict (asset_id, ex_date) do update set
              share_ratio = excluded.share_ratio,
              source = excluded.source,
              fetched_at = now()
            """,
            rows,
            page_size=500,
        )
    conn.commit()
    return len(rows)


def main() -> None:
    args = parse_args()
    since = date.today() - timedelta(days=366 * max(1, args.years))
    exchanges = sorted(SUFFIX) if args.exchange == "ALL" else [args.exchange]
    conn = psycopg2.connect(args.database_url)
    scanned = batches_failed = batches = written = 0
    try:
        for exchange in exchanges:
            assets = load_assets(conn, exchange, args.limit, priority_only=True)
            print(f"{exchange}: {len(assets)} priority stocks, ex-dates since {since}")
            for start in range(0, len(assets), args.batch_size):
                batch = assets[start : start + args.batch_size]
                batches += 1
                found = fetch_batch(batch, exchange, max(1, args.retries), since, args.years)
                if found is None:
                    batches_failed += 1
                else:
                    scanned += len(found)
                    rows = [row for rows_ in found.values() for row in rows_]
                    if not args.dry_run:
                        written += upsert(conn, rows)
                    for row in rows:
                        print(f"  {exchange} {row[0][:8]} ex={row[1]} ratio={row[2]}")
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

#!/usr/bin/env python3
"""Refresh active Indian stock quotes and today's OHLCV in Yahoo batches."""

from __future__ import annotations

import argparse
import os
import time
from dataclasses import dataclass
from datetime import date, datetime
from zoneinfo import ZoneInfo

import pandas as pd
import psycopg2
from psycopg2.extras import execute_values
import yfinance as yf


DEFAULT_DATABASE_URL = "postgresql://localhost:5432/investogenie"
SUFFIX = {"NSE": "NS", "BSE": "BO"}


@dataclass(frozen=True)
class Asset:
    asset_id: str
    ticker: str
    previous_close: float | None


@dataclass(frozen=True)
class Quote:
    price: float
    change_pct: float | None
    as_of: date
    open: float
    high: float
    low: float
    volume: int | None


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL", DEFAULT_DATABASE_URL))
    parser.add_argument("--exchange", choices=["ALL", *sorted(SUFFIX)], default="ALL")
    parser.add_argument("--batch-size", type=int, default=100)
    parser.add_argument("--limit", type=int)
    parser.add_argument("--sleep", type=float, default=0.2)
    parser.add_argument("--retries", type=int, default=2)
    parser.add_argument("--priority-only", action="store_true")
    parser.add_argument("--post-close", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    return parser.parse_args()


def load_assets(conn, exchange: str, limit: int | None, priority_only: bool = False,
                *, include_breeze: bool = False, before_session: date | None = None) -> list[Asset]:
    params: list[object] = [before_session, before_session, exchange, priority_only, exchange, include_breeze]
    limit_sql = ""
    if limit is not None:
        params.append(max(1, limit))
        limit_sql = "limit %s"
    with conn.cursor() as cur:
        cur.execute(
            f"""
            select a.id::text,a.ticker,latest.close,
                   exists (
                     select 1 from public.swing_trade_ledger l
                      where l.asset_id=a.id and l.status='OPEN'
                   ) or exists (
                     select 1 from public.forward_test_positions f
                      where f.asset_id=a.id and f.status='OPEN'
                   ) ledger_open
              from public.assets a
              left join public.latest_quotes q on q.asset_id=a.id
              left join lateral (
                select o.close
                  from public.daily_ohlcv o
                 where o.asset_id=a.id and (%s::date is null or o.date < %s::date)
                 order by o.date desc
                 limit 1
              ) latest on true
              left join lateral (
                select max(s.score) score
                  from public.swing_signals s
                 where s.asset_id=a.id
                   and s.verdict <> 'NO_SETUP'
              ) signal on true
              left join lateral (
                select max(t.last_seen_at) last_seen_at
                  from public.live_market_targets t
                 where t.asset_id=a.id
                   -- Retain candidate quote targets across weekends and exchange
                   -- holidays. Strategy eligibility is recalculated separately.
                   and t.last_seen_at >= now() - interval '7 days'
              ) priority on true
             where a.exchange=%s
               and a.asset_class='STOCK'
               and a.is_active
               and a.ticker !~ '-RE[0-9]*$'
               and not exists (
                 select 1 from public.asset_tracking_exclusions x where x.asset_id=a.id
               )
               and (
                 not %s
                 or exists (
                   select 1 from public.swing_trade_ledger l
                    where l.asset_id=a.id and l.status='OPEN'
                 )
                 or exists (
                   select 1 from public.forward_test_positions f
                    where f.asset_id=a.id and f.status='OPEN'
                 )
                 or exists (
                   select 1 from public.live_market_targets t
                    where t.asset_id=a.id and t.last_seen_at >= now() - interval '7 days'
                 )
                 or a.id in (
                   select s.asset_id from public.swing_signals s
                    where s.country='IN' and s.exchange=%s and s.verdict <> 'NO_SETUP'
                    order by s.score desc,s.ticker limit 120
                 )
               )
               and (%s or not (
                 coalesce(q.source, '')='BREEZE_LIVE'
                 and q.as_of::date=(now() at time zone 'Asia/Kolkata')::date
               ))
             order by ledger_open desc,(priority.last_seen_at is not null) desc,
                      priority.last_seen_at desc nulls last,(signal.score is not null) desc,
                      signal.score desc nulls last,a.ticker
             {limit_sql}
            """,
            params,
        )
        return [
            Asset(row[0], row[1], float(row[2]) if row[2] is not None else None)
            for row in cur.fetchall()
        ]


def quote_from_section(section: pd.DataFrame, previous_close: float | None, today: date) -> Quote | None:
    if section.empty or "Close" not in section.columns:
        return None
    closes = pd.to_numeric(section["Close"], errors="coerce").dropna()
    closes = closes[closes > 0]
    if closes.empty:
        return None
    timestamp = pd.Timestamp(closes.index[-1])
    if timestamp.tzinfo is not None:
        timestamp = timestamp.tz_convert("Asia/Kolkata")
    as_of = timestamp.date()
    if as_of != today:
        return None
    price = float(closes.iloc[-1])
    def numeric_column(name: str) -> pd.Series:
        if name not in section.columns:
            return pd.Series(dtype="float64")
        return pd.to_numeric(section[name], errors="coerce").dropna()

    opens = numeric_column("Open")
    highs = numeric_column("High")
    lows = numeric_column("Low")
    volumes = numeric_column("Volume")
    open_price = float(opens.iloc[0]) if not opens.empty else price
    high_price = float(highs.max()) if not highs.empty else price
    low_price = float(lows.min()) if not lows.empty else price
    volume = int(volumes.clip(lower=0).sum()) if not volumes.empty else None
    change_pct = (
        (price - previous_close) / previous_close * 100
        if previous_close is not None and previous_close > 0
        else None
    )
    return Quote(price, change_pct, as_of, open_price, high_price, low_price, volume)


def fetch_batch(assets: list[Asset], exchange: str, retries: int, today: date, *, post_close: bool = False) -> dict[str, Quote]:
    symbols = [f"{asset.ticker}.{SUFFIX[exchange]}" for asset in assets]
    last_error: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            frame = yf.download(
                tickers=symbols,
                period="1d",
                interval="1d" if post_close else "5m",
                group_by="ticker",
                auto_adjust=False,
                actions=False,
                progress=False,
                threads=True,
                timeout=30,
            )
            result: dict[str, Quote] = {}
            if not isinstance(frame.columns, pd.MultiIndex):
                if len(assets) == 1:
                    quote = quote_from_section(frame, assets[0].previous_close, today)
                    if quote:
                        result[assets[0].asset_id] = quote
                return result
            available = set(frame.columns.get_level_values(0))
            for asset, symbol in zip(assets, symbols):
                if symbol not in available:
                    continue
                quote = quote_from_section(frame[symbol], asset.previous_close, today)
                if quote:
                    result[asset.asset_id] = quote
            return result
        except Exception as exc:
            last_error = exc
            if attempt < retries:
                time.sleep(2 ** (attempt - 1))
    print(f"Yahoo batch failed: {last_error}")
    return {}


# A post-close Yahoo quote may replace a same-day BREEZE_LIVE quote only when the two agree within this
# fraction. The official close (last-30-minute VWAP) and the last traded price normally differ by well under
# 1%; a larger gap means one source is wrong or stale, so the existing quote is kept and the finalized
# bhavcopy close replaces it later.
POST_CLOSE_MAX_BREEZE_DEVIATION = float(os.environ.get("INDIA_POST_CLOSE_MAX_BREEZE_DEVIATION", "0.05"))


def latest_quotes_guard_sql(post_close: bool = False, max_breeze_deviation: float | None = None) -> str:
    """SQL WHERE guard for latest_quotes upserts.

    - Intraday (post_close=False): never overwrites same-day BREEZE_LIVE quotes.
    - Post-close (post_close=True): never overwrites finalized BHAVCOPY or EOD quotes, and may refresh a
      same-day BREEZE_LIVE quote only when the new price is within `max_breeze_deviation` of it.

    The text is used as part of an `execute_values` template, so a literal percent sign must be written
    as `%%` (an unescaped `'%BHAVCOPY%'` raises "unsupported format character").
    """
    if post_close:
        limit = float(POST_CLOSE_MAX_BREEZE_DEVIATION if max_breeze_deviation is None else max_breeze_deviation)
        return f"""
            where (
                public.latest_quotes.as_of = excluded.as_of
                and (coalesce(public.latest_quotes.source, '') like '%%BHAVCOPY%%'
                  or coalesce(public.latest_quotes.source, '') like '%%EOD%%')
              ) is not true
              and (
                public.latest_quotes.source='BREEZE_LIVE'
                and public.latest_quotes.as_of::date=(now() at time zone 'Asia/Kolkata')::date
                and public.latest_quotes.price > 0
                and abs(excluded.price / public.latest_quotes.price - 1) > {limit!r}
              ) is not true
        """
    return """
            where not (
              public.latest_quotes.source='BREEZE_LIVE'
              and public.latest_quotes.as_of::date=(now() at time zone 'Asia/Kolkata')::date
              and excluded.source<>'BREEZE_LIVE'
            )
    """


def upsert_market_data(conn, rows: list[tuple], post_close: bool = False) -> int:
    if not rows:
        return 0
    quote_guard_sql = latest_quotes_guard_sql(post_close)
    with conn.cursor() as cur:
        execute_values(
            cur,
            f"""
            insert into public.latest_quotes
              (asset_id,price,change_pct,currency,as_of,source)
            values %s
            on conflict (asset_id) do update set
              price=excluded.price,
              change_pct=excluded.change_pct,
              currency=excluded.currency,
              as_of=excluded.as_of,
              source=excluded.source,
              session_volume=case
                when public.latest_quotes.session_volume_date = excluded.as_of::date
                 and public.latest_quotes.session_volume_source = excluded.source
                then public.latest_quotes.session_volume
                else null
              end,
              session_volume_date=case
                when public.latest_quotes.session_volume_date = excluded.as_of::date
                 and public.latest_quotes.session_volume_source = excluded.source
                then public.latest_quotes.session_volume_date
                else null
              end,
              session_volume_source=case
                when public.latest_quotes.session_volume_date = excluded.as_of::date
                 and public.latest_quotes.session_volume_source = excluded.source
                then public.latest_quotes.session_volume_source
                else null
              end,
              session_volume_at=case
                when public.latest_quotes.session_volume_date = excluded.as_of::date
                 and public.latest_quotes.session_volume_source = excluded.source
                then public.latest_quotes.session_volume_at
                else null
              end,
              updated_at=now()
            {quote_guard_sql}
            """,
            [row[:6] for row in rows],
            page_size=500,
        )
        execute_values(
            cur,
            """
            insert into public.daily_ohlcv
              (asset_id,date,open,high,low,close,volume,source)
            values %s
            on conflict (asset_id,date) do update set
              open=excluded.open,
              high=excluded.high,
              low=excluded.low,
              close=excluded.close,
              volume=excluded.volume,
              source=excluded.source
            where (
                coalesce(public.daily_ohlcv.source, '') not like '%%BHAVCOPY%%'
                and coalesce(public.daily_ohlcv.source, '') not like '%%EOD%%'
              )
              and (
                coalesce(public.daily_ohlcv.source, '') not like 'BREEZE_%%'
                or public.daily_ohlcv.open is null or public.daily_ohlcv.open <= 0
                or public.daily_ohlcv.high is null or public.daily_ohlcv.high <= 0
                or public.daily_ohlcv.low is null or public.daily_ohlcv.low <= 0
                or public.daily_ohlcv.close is null or public.daily_ohlcv.close <= 0
              )
            """,
            [
                (asset_id, as_of, open_price, high, low, price, volume, "YAHOO_FINANCE_LIVE")
                for asset_id, price, _change_pct, _currency, as_of, _source,
                    open_price, high, low, volume in rows
            ],
            page_size=500,
        )
    conn.commit()
    return len(rows)


def sync_nifty_history(conn, dry_run: bool) -> int:
    """Keep a short Nifty history for the ledger's market-shock detector."""
    with conn.cursor() as cur:
        cur.execute(
            """select id::text from public.assets
                 where ticker='NIFTY' and country='IN'
                 order by case when exchange='NSE' then 0 else 1 end limit 1"""
        )
        row = cur.fetchone()
    if not row:
        return 0

    frame = yf.download(
        "^NSEI",
        period="7d",
        interval="1d",
        auto_adjust=False,
        actions=False,
        progress=False,
        threads=False,
        timeout=30,
    )
    if frame.empty:
        return 0
    if isinstance(frame.columns, pd.MultiIndex):
        frame.columns = frame.columns.get_level_values(0)

    payload: list[tuple] = []
    for index, values in frame.iterrows():
        close = pd.to_numeric(values.get("Close"), errors="coerce")
        if pd.isna(close) or float(close) <= 0:
            continue
        volume = pd.to_numeric(values.get("Volume"), errors="coerce")
        payload.append((
            row[0], pd.Timestamp(index).date(),
            float(values["Open"]) if pd.notna(values.get("Open")) else None,
            float(values["High"]) if pd.notna(values.get("High")) else None,
            float(values["Low"]) if pd.notna(values.get("Low")) else None,
            float(close), int(volume) if pd.notna(volume) else None,
        ))
    if dry_run or not payload:
        return len(payload)
    with conn.cursor() as cur:
        execute_values(
            cur,
            """
            insert into public.daily_ohlcv (asset_id,date,open,high,low,close,volume,source)
            values %s
            on conflict (asset_id,date) do update set
              open=excluded.open,high=excluded.high,low=excluded.low,
              close=excluded.close,volume=excluded.volume,source=excluded.source
            where (
                coalesce(public.daily_ohlcv.source, '') not like '%%BHAVCOPY%%'
                and coalesce(public.daily_ohlcv.source, '') not like '%%EOD%%'
              )
              and (
                coalesce(public.daily_ohlcv.source, '') not like 'BREEZE_%%'
                or public.daily_ohlcv.open is null or public.daily_ohlcv.open <= 0
                or public.daily_ohlcv.high is null or public.daily_ohlcv.high <= 0
                or public.daily_ohlcv.low is null or public.daily_ohlcv.low <= 0
                or public.daily_ohlcv.close is null or public.daily_ohlcv.close <= 0
              )
            """,
            [(*row, "YAHOO_FINANCE_LIVE") for row in payload],
        )
    conn.commit()
    return len(payload)


# Permit a modest unavailable tail without treating an empty refresh as success.
POST_CLOSE_MIN_COVERAGE = 0.80


def post_close_coverage(conn, assets: list[Asset], session_date: date) -> int:
    with conn.cursor() as cur:
        cur.execute(
            """select count(*) from public.latest_quotes
                where asset_id = any(%s::uuid[]) and as_of = %s and price > 0
                  and (
                    source in ('YAHOO_FINANCE_POST_CLOSE', 'NSE_BHAVCOPY', 'BSE_BHAVCOPY')
                    or coalesce(source, '') like '%%BHAVCOPY%%'
                    or coalesce(source, '') like '%%EOD%%'
                  )""",
            ([asset.asset_id for asset in assets], session_date),
        )
        return int(cur.fetchone()[0])


def post_close_coverage_ok(
    counts: list[tuple[str, int, int]],
    min_coverage: float = POST_CLOSE_MIN_COVERAGE,
) -> bool:
    """Require >= min_coverage overall, plus >= min_coverage on NSE when present.

    BSE (.BO) priority tickers are a smaller, flakier subset on Yahoo Finance; a small
    BSE tail below 80% should not block EOD trade recovery when NSE and overall coverage
    are healthy.
    """
    valid = [(ex, covered, total) for ex, covered, total in counts if total > 0]
    if not valid:
        return False
    total_covered = sum(covered for _, covered, _ in valid)
    total_assets = sum(total for _, _, total in valid)
    if total_covered / total_assets < min_coverage:
        return False
    for ex, covered, total in valid:
        if ex == "NSE" and covered / total < min_coverage:
            return False
    return True


def main() -> None:
    args = parse_args()
    today = datetime.now(ZoneInfo("Asia/Kolkata")).date()
    conn = psycopg2.connect(args.database_url)
    try:
        exchanges = ["NSE", "BSE"] if args.exchange == "ALL" else [args.exchange]
        benchmark_rows = sync_nifty_history(conn, args.dry_run) if "NSE" in exchanges else 0
        print(f"Nifty market-regime history: {benchmark_rows} session(s) refreshed.")
        post_close_counts = []
        for exchange in exchanges:
            assets = load_assets(
                conn, exchange, args.limit, args.priority_only,
                include_breeze=args.post_close, before_session=today if args.post_close else None,
            )
            batch_size = max(1, args.batch_size)
            resolved_count = 0
            written = 0
            scope = "priority" if args.priority_only else "active"
            print(f"Refreshing live quotes and OHLCV for {len(assets)} {scope} {exchange} stocks.")
            for start in range(0, len(assets), batch_size):
                batch = assets[start : start + batch_size]
                resolved = fetch_batch(batch, exchange, max(1, args.retries), today, post_close=args.post_close)
                source_label = "YAHOO_FINANCE_POST_CLOSE" if args.post_close else "YAHOO_FINANCE_LIVE"
                rows = [
                    (
                        asset_id, quote.price, quote.change_pct, "INR", quote.as_of,
                        source_label, quote.open, quote.high, quote.low, quote.volume,
                    )
                    for asset_id, quote in resolved.items()
                ]
                resolved_count += len(resolved)
                if not args.dry_run:
                    written += upsert_market_data(conn, rows, post_close=args.post_close)
                print(f"  {exchange} batch {start // batch_size + 1}: {resolved_count}/{len(assets)} resolved")
                if args.sleep > 0:
                    time.sleep(args.sleep)
            print(
                f"India live sync complete: exchange={exchange} "
                f"assets={len(assets)} resolved={resolved_count} written={written}"
            )
            if args.post_close and assets and not args.dry_run:
                covered = post_close_coverage(conn, assets, today)
                post_close_counts.append((exchange, covered, len(assets)))
                print(f"[post-close] {exchange} current close coverage: {covered}/{len(assets)}")
        if args.post_close and not args.dry_run:
            if not post_close_coverage_ok(post_close_counts):
                raise SystemExit("Post-close quote coverage below 80%; recovery remains pending")
    finally:
        conn.close()


if __name__ == "__main__":
    main()

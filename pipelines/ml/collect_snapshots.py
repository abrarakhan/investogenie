#!/usr/bin/env python3
"""Persist canonical Python-calculated ML features for one scheduler run."""

from __future__ import annotations

import argparse
import json
import os
import sys
from decimal import Decimal

import psycopg2
from psycopg2.extras import Json

from features import FeatureBar, build_feature_vector, liquidity_bucket


FEATURE_VERSION = "strong-swing-features-v2"
INCLUSION_POLICY_VERSION = "strong-swing-entry-eligible-v1"
UNIVERSE_VERSION = "strong-swing-candidate-universe-v1"
INCLUDED_STATUSES = {"EXECUTION_READY", "WAIT_FOR_ENTRY"}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL"), required=False)
    parser.add_argument("--scheduler-run-id", required=True)
    parser.add_argument("--market", choices=("IN", "US"), required=True)
    parser.add_argument("--market-date", required=True)
    args = parser.parse_args()
    if not args.database_url:
        parser.error("--database-url or DATABASE_URL is required")
    return args


def load_snapshots(cur, scheduler_run_id: str, market: str, market_date: str) -> list[dict[str, object]]:
    cur.execute(
        """
        select snapshot_id::text,asset_id::text,status,metrics,calendar_version,data_cutoff
          from public.strong_swing_snapshots
         where source='scheduled' and scheduler_run_id=%s and market=%s and market_date=%s
           and feature_version=%s
         order by rank,asset_id
        """,
        (scheduler_run_id, market, market_date, FEATURE_VERSION),
    )
    columns = [item.name for item in cur.description]
    return [dict(zip(columns, row)) for row in cur.fetchall()]


def load_bars(cur, asset_id: str, market_date: str) -> list[FeatureBar]:
    cur.execute(
        """
        select open,high,low,close,volume
          from public.daily_ohlcv
         where asset_id=%s and date<=%s
         order by date desc limit 260
        """,
        (asset_id, market_date),
    )
    return [FeatureBar(Decimal(str(row[3])), Decimal(str(row[0])), Decimal(str(row[1])),
                       Decimal(str(row[2])), Decimal(str(row[4]))) for row in reversed(cur.fetchall())]


def load_point_in_time_news_features(cur, market: str, asset_id: str, data_cutoff, market_date: str) -> dict[str, str | int | None]:
    """Point-in-time news & results-calendar features strictly at or before data_cutoff (zero look-ahead)."""
    defaults: dict[str, str | int | None] = {
        "news_impact_count": 0,
        "news_positive_count": 0,
        "news_negative_count": 0,
        "news_weighted_sentiment": None,
        "news_max_severity": None,
        "days_to_results": None,
    }
    try:
        cur.execute(
            """
            select count(*)::int total,
                   count(*) filter (where i.direction = 'POSITIVE')::int pos,
                   count(*) filter (where i.direction = 'NEGATIVE')::int neg,
                   case when sum(i.confidence) > 0
                        then round((sum(i.sentiment_score * i.confidence) / sum(i.confidence))::numeric, 4)::text
                        else null end weighted_sentiment,
                   max(i.severity)::text max_severity
              from public.news_impacts i
              join public.news_articles a on a.id = i.article_id
             where i.market = %s
               and (i.asset_id = %s or i.scope = 'MARKET')
               and a.published_at <= %s
               and a.published_at >= %s - interval '7 days'
            """,
            (market, asset_id, data_cutoff, data_cutoff),
        )
        row = cur.fetchone()
        if row:
            defaults["news_impact_count"] = int(row[0] or 0)
            defaults["news_positive_count"] = int(row[1] or 0)
            defaults["news_negative_count"] = int(row[2] or 0)
            defaults["news_weighted_sentiment"] = row[3]
            defaults["news_max_severity"] = row[4]
        cur.execute(
            """
            select (min(event_date) - %s::date)::int
              from public.corporate_events
             where asset_id = %s and event_type = 'RESULTS' and event_date >= %s::date
            """,
            (market_date, asset_id, market_date),
        )
        ev = cur.fetchone()
        if ev and ev[0] is not None:
            defaults["days_to_results"] = int(ev[0])
    except Exception:
        pass
    return defaults


def compute_nse_microstructure_features(
    bars: list[FeatureBar],
    atr_pct: Decimal | None,
    deliv_pct: float | None,
    deliv_avg_10d: float | None,
) -> dict[str, float | int | None]:
    """Point-in-time NSE buyer/seller exhaustion & intraday fade features (zero look-ahead)."""
    upper_wick_ratio_5d: float | None = None
    fade_sessions_10d = 0
    high_to_close_fade_atr: float | None = None
    deliv_pct_vs_10d_avg: float | None = None
    volume_weighted_close_loc_5d: float | None = None

    if bars:
        recent_5 = bars[-5:]
        wicks: list[float] = []
        vw_num = 0.0
        vw_den = 0.0
        for b in recent_5:
            rng = float(b.high - b.low)
            if rng > 0.0:
                body_top = float(max(b.open, b.close))
                wicks.append(max(0.0, (float(b.high) - body_top) / rng))
                vol = float(b.volume)
                if vol > 0.0:
                    close_loc = (float(b.close) - float(b.low)) / rng
                    vw_num += close_loc * vol
                    vw_den += vol
        if wicks:
            upper_wick_ratio_5d = round(sum(wicks) / len(wicks), 4)
        if vw_den > 0.0:
            volume_weighted_close_loc_5d = round(vw_num / vw_den, 4)

        start_idx = max(5, len(bars) - 10)
        for idx in range(start_idx, len(bars)):
            b = bars[idx]
            rng = float(b.high - b.low)
            if rng <= 0.0:
                continue
            prior_5_high = max(float(p.high) for p in bars[idx - 5:idx])
            close_loc = (float(b.close) - float(b.low)) / rng
            if float(b.high) > prior_5_high and close_loc < 0.50:
                fade_sessions_10d += 1

        latest = bars[-1]
        if atr_pct is not None and atr_pct > Decimal("0") and latest.close > Decimal("0"):
            atr = float(latest.close * atr_pct / Decimal("100"))
            if atr > 0.0:
                high_to_close_fade_atr = round(max(0.0, (float(latest.high) - float(latest.close)) / atr), 4)

    if deliv_pct is not None and deliv_avg_10d is not None:
        deliv_pct_vs_10d_avg = round(deliv_pct - deliv_avg_10d, 2)

    return {
        "upper_wick_ratio_5d": upper_wick_ratio_5d,
        "fade_sessions_10d": fade_sessions_10d,
        "high_to_close_fade_atr": high_to_close_fade_atr,
        "deliv_pct_vs_10d_avg": deliv_pct_vs_10d_avg,
        "volume_weighted_close_loc_5d": volume_weighted_close_loc_5d,
    }


def load_point_in_time_market_context(
    cur,
    market: str,
    asset_ids: list[str],
    market_date: str,
) -> tuple[dict[str, tuple[float | None, float | None, float | None]], dict[str, float], set[str], float | None]:
    """Batch-load zero-lookahead India delivery, Sector Thrust, Mid-Way, and market breadth."""
    delivery_map: dict[str, tuple[float | None, float | None, float | None]] = {}
    thrust_map: dict[str, float] = {}
    midway_set: set[str] = set()
    breadth_pct: float | None = None
    if not asset_ids or not hasattr(cur, "execute"):
        return delivery_map, thrust_map, midway_set, breadth_pct

    # 1. Point-in-time delivery % and 20-session relative delivery (India NSE/BSE)
    if market == "IN":
        try:
            cur.execute("savepoint ml_ctx_deliv")
            cur.execute(
                """
                with recent as (
                  select asset_id::text as aid, date, deliv_pct::float, deliv_qty::float,
                         row_number() over (partition by asset_id order by date desc) as rn
                    from public.daily_delivery_metrics
                   where asset_id = any(%s::uuid[])
                     and date <= %s::date
                     and date >= %s::date - interval '45 days'
                ), latest as (
                  select aid, date, deliv_pct, deliv_qty from recent where rn = 1 and date >= %s::date - interval '3 days'
                ), base as (
                  select aid,
                         avg(deliv_qty) filter (where rn between 2 and 21) as avg_qty,
                         avg(deliv_pct) filter (where rn between 2 and 11) as avg_deliv_pct_10d
                    from recent
                   where rn between 2 and 21
                   group by aid
                )
                select l.aid, l.deliv_pct,
                       case when b.avg_qty > 0 and l.deliv_qty is not null then l.deliv_qty / b.avg_qty else null end as rel_deliv,
                       b.avg_deliv_pct_10d
                  from latest l
                  left join base b on b.aid = l.aid
                """,
                (asset_ids, market_date, market_date, market_date),
            )
            for aid, deliv_pct, rel_deliv, avg_deliv_pct_10d in cur.fetchall():
                delivery_map[aid] = (
                    round(float(deliv_pct), 2) if deliv_pct is not None else None,
                    round(float(rel_deliv), 3) if rel_deliv is not None else None,
                    round(float(avg_deliv_pct_10d), 2) if avg_deliv_pct_10d is not None else None,
                )
            cur.execute("release savepoint ml_ctx_deliv")
        except Exception:
            cur.execute("rollback to savepoint ml_ctx_deliv")
            cur.execute("release savepoint ml_ctx_deliv")

    # 2. Point-in-time Sector Thrust membership (latest run <= market_date)
    try:
        cur.execute("savepoint ml_ctx_thrust")
        cur.execute(
            """
            with latest_run as (
              select id from public.sector_thrust_runs
               where market = %s and session_date <= %s::date and session_date >= %s::date - interval '3 days'
                 and status in ('LIVE', 'EOD')
               order by session_date desc, checkpoint_at desc
               limit 1
            )
            select m.asset_id::text, max(coalesce(g.median_return_pct::float, 0.0))
              from latest_run r
              join public.sector_thrust_groups g on g.run_id = r.id and g.status = 'ACTIVE'
              join public.sector_thrust_members m on m.group_id = g.id
             where m.asset_id = any(%s::uuid[])
             group by m.asset_id
            """,
            (market, market_date, market_date, asset_ids),
        )
        for aid, med_ret in cur.fetchall():
            thrust_map[aid] = round(float(med_ret or 0.0), 3)
        cur.execute("release savepoint ml_ctx_thrust")
    except Exception:
        cur.execute("rollback to savepoint ml_ctx_thrust")
        cur.execute("release savepoint ml_ctx_thrust")

    # 3. Point-in-time Mid-Way setup presence
    if market == "IN":
        try:
            cur.execute("savepoint ml_ctx_midway")
            cur.execute(
                """
                select distinct asset_id::text
                  from public.trend_continuation_signals
                 where asset_id = any(%s::uuid[])
                   and asof_market_date = %s::date
                   and setup_variant is not null
                """,
                (asset_ids, market_date),
            )
            midway_set = {row[0] for row in cur.fetchall()}
            cur.execute("release savepoint ml_ctx_midway")
        except Exception:
            cur.execute("rollback to savepoint ml_ctx_midway")
            cur.execute("release savepoint ml_ctx_midway")

    # 4. Point-in-time market breadth (% of snapshot universe closing above its 20-day avg)
    try:
        cur.execute("savepoint ml_ctx_breadth")
        cur.execute(
            """
            with bars as (
              select asset_id, close::float,
                     row_number() over (partition by asset_id order by date desc) as rn
                from public.daily_ohlcv
               where asset_id = any(%s::uuid[])
                 and date <= %s::date
                 and date >= %s::date - interval '40 days'
            ), stats as (
              select asset_id,
                     max(case when rn = 1 then close end) as last_close,
                     avg(close) filter (where rn <= 20) as sma20,
                     count(*) filter (where rn <= 20) as cnt
                from bars
               where rn <= 20
               group by asset_id
            )
            select avg(case when last_close > sma20 then 100.0 else 0.0 end)
              from stats
             where cnt >= 15 and sma20 > 0
            """,
            (asset_ids, market_date, market_date),
        )
        row = cur.fetchone()
        if row and row[0] is not None:
            breadth_pct = round(float(row[0]), 2)
        cur.execute("release savepoint ml_ctx_breadth")
    except Exception:
        cur.execute("rollback to savepoint ml_ctx_breadth")
        cur.execute("release savepoint ml_ctx_breadth")

    return delivery_map, thrust_map, midway_set, breadth_pct


def should_fail(written: int, skipped: int, invalid: int) -> bool:
    """Fail when nothing was usable or more than half of candidates failed validation."""
    return invalid > 0 and invalid > written + skipped


def collect(conn, scheduler_run_id: str, market: str, market_date: str) -> tuple[int, int, int]:
    written = skipped = invalid = 0
    with conn.cursor() as cur:
        snapshots = load_snapshots(cur, scheduler_run_id, market, market_date)
        asset_ids = list({str(s["asset_id"]) for s in snapshots})
        delivery_map, thrust_map, midway_set, breadth_pct = load_point_in_time_market_context(
            cur, market, asset_ids, market_date,
        )
        for snapshot in snapshots:
            metrics = snapshot["metrics"] if isinstance(snapshot["metrics"], dict) else json.loads(snapshot["metrics"])
            aid = str(snapshot["asset_id"])
            bars: list[FeatureBar] = []
            try:
                # Corrupt stored bars (e.g. NULL volume) raise decimal.InvalidOperation, an
                # ArithmeticError: that candidate is unusable, it must not abort the whole run.
                bars = load_bars(cur, aid, market_date)
                features = build_feature_vector(bars, metrics)
            except (ArithmeticError, ValueError) as exc:
                invalid += 1
                print(
                    f"[ml-snapshots] unusable candidate asset={aid} "
                    f"bars={len(bars)}: {type(exc).__name__}: {exc}",
                    file=sys.stderr,
                )
                continue
            features.update(load_point_in_time_news_features(cur, market, aid, snapshot["data_cutoff"], market_date))
            deliv_pct, rel_deliv, avg_deliv_pct_10d = delivery_map.get(aid, (None, None, None))
            raw_atr_pct = metrics.get("atrPct")
            atr_pct_dec = Decimal(str(raw_atr_pct)) if raw_atr_pct is not None and not isinstance(raw_atr_pct, bool) else None
            features.update({
                "deliv_pct": deliv_pct,
                "rel_deliv_20d": rel_deliv,
                "sector_thrust_active": 1 if aid in thrust_map else 0,
                "sector_thrust_return_pct": thrust_map.get(aid, 0.0),
                "midway_variant_active": 1 if aid in midway_set else 0,
                "market_breadth_20d_pct": breadth_pct,
                **compute_nse_microstructure_features(bars, atr_pct_dec, deliv_pct, avg_deliv_pct_10d),
            })
            average_value = metrics.get("averageTradedValue20")
            average_value_decimal = Decimal(str(average_value)) if average_value is not None else None
            bucket = liquidity_bucket(average_value_decimal)
            eligible = str(snapshot["status"]) in INCLUDED_STATUSES
            cur.execute(
                """
                insert into public.ml_universe_snapshots
                  (market,market_date,universe_version,asset_id,eligible,liquidity_bucket,
                   market_cap_bucket,eligibility_reason)
                values (%s,%s,%s,%s,%s,%s,'UNKNOWN',%s)
                on conflict (market,market_date,universe_version,asset_id) do update set
                  eligible=excluded.eligible,liquidity_bucket=excluded.liquidity_bucket,
                  eligibility_reason=excluded.eligibility_reason
                returning id
                """,
                (market, market_date, UNIVERSE_VERSION, snapshot["asset_id"], eligible, bucket,
                 Json({"candidate_status": snapshot["status"], "market_cap": "unavailable-point-in-time"})),
            )
            universe_id = cur.fetchone()[0]
            cur.execute(
                """
                insert into public.ml_feature_snapshots
                  (candidate_snapshot_id,universe_snapshot_id,market,asset_id,asof_market_date,
                   snapshot_source,candidate_status,feature_version,inclusion_policy_version,
                   calendar_version,data_timestamp,feature_values,eligible_for_training)
                values (%s,%s,%s,%s,%s,'scheduled',%s,%s,%s,%s,%s,%s,%s)
                on conflict (candidate_snapshot_id,feature_version) do nothing
                returning id
                """,
                (snapshot["snapshot_id"], universe_id, market, snapshot["asset_id"], market_date,
                 snapshot["status"], FEATURE_VERSION, INCLUSION_POLICY_VERSION,
                 snapshot["calendar_version"], snapshot["data_cutoff"], Json(features), eligible),
            )
            if cur.fetchone() is None:
                skipped += 1
            else:
                written += 1
    return written, skipped, invalid


def main() -> None:
    args = parse_args()
    with psycopg2.connect(args.database_url) as conn:
        with conn.cursor() as cur:
            cur.execute("select pg_advisory_xact_lock(hashtext(%s))", (f"ml-snapshot:{args.scheduler_run_id}",))
        written, skipped, invalid = collect(conn, args.scheduler_run_id, args.market, args.market_date)
    print(json.dumps({"written": written, "skipped": skipped, "invalid": invalid}, sort_keys=True))
    if should_fail(written, skipped, invalid):
        raise SystemExit(1)


if __name__ == "__main__":
    main()

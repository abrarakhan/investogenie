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


def should_fail(written: int, skipped: int, invalid: int) -> bool:
    """Fail when nothing was usable or more than half of candidates failed validation."""
    return invalid > 0 and invalid > written + skipped


def collect(conn, scheduler_run_id: str, market: str, market_date: str) -> tuple[int, int, int]:
    written = skipped = invalid = 0
    with conn.cursor() as cur:
        snapshots = load_snapshots(cur, scheduler_run_id, market, market_date)
        for snapshot in snapshots:
            metrics = snapshot["metrics"] if isinstance(snapshot["metrics"], dict) else json.loads(snapshot["metrics"])
            bars: list[FeatureBar] = []
            try:
                # Corrupt stored bars (e.g. NULL volume) raise decimal.InvalidOperation, an
                # ArithmeticError: that candidate is unusable, it must not abort the whole run.
                bars = load_bars(cur, str(snapshot["asset_id"]), market_date)
                features = build_feature_vector(bars, metrics)
            except (ArithmeticError, ValueError) as exc:
                invalid += 1
                print(
                    f"[ml-snapshots] unusable candidate asset={snapshot['asset_id']} "
                    f"bars={len(bars)}: {type(exc).__name__}: {exc}",
                    file=sys.stderr,
                )
                continue
            features.update(load_point_in_time_news_features(cur, market, str(snapshot["asset_id"]), snapshot["data_cutoff"], market_date))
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

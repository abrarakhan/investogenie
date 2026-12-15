#!/usr/bin/env python3
"""Backfill point-in-time NSE buyer/seller exhaustion features onto existing ml_feature_snapshots.

Strict zero look-ahead: only reads daily_ohlcv and daily_delivery_metrics with date <= asof_market_date.
Safe to re-run (idempotent merge into feature_values JSONB).
"""

from __future__ import annotations

import argparse
import json
import os
from decimal import Decimal

import psycopg2
from psycopg2.extras import Json

from collect_snapshots import compute_nse_microstructure_features, load_bars, load_point_in_time_market_context


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL"), required=False)
    parser.add_argument("--market", choices=("IN", "US"), default="IN")
    parser.add_argument("--force", action="store_true", help="Recompute even if upper_wick_ratio_5d already exists")
    args = parser.parse_args()
    if not args.database_url:
        parser.error("--database-url or DATABASE_URL is required")
    return args


def backfill(conn, market: str, force: bool = False) -> tuple[int, int]:
    updated = 0
    skipped = 0
    with conn.cursor() as cur:
        where_clause = "" if force else "and not (feature_values ? 'upper_wick_ratio_5d')"
        cur.execute(
            f"""
            select id, asset_id::text, asof_market_date::text, feature_values
              from public.ml_feature_snapshots
             where market = %s
               {where_clause}
             order by asof_market_date asc, asset_id asc
            """,
            (market,),
        )
        rows = cur.fetchall()
        by_date: dict[str, list[tuple[int, str, dict]]] = {}
        for snap_id, aid, mdate, raw_fv in rows:
            fv = raw_fv if isinstance(raw_fv, dict) else json.loads(raw_fv or "{}")
            by_date.setdefault(mdate, []).append((snap_id, aid, fv))

        for mdate, items in by_date.items():
            asset_ids = list({aid for _, aid, _ in items})
            delivery_map, _, _, _ = load_point_in_time_market_context(cur, market, asset_ids, mdate)
            for snap_id, aid, fv in items:
                try:
                    bars = load_bars(cur, aid, mdate)
                    raw_atr = fv.get("atr_pct")
                    atr_pct = Decimal(str(raw_atr)) if raw_atr is not None else None
                    deliv_pct, _, avg_deliv_10d = delivery_map.get(aid, (None, None, None))
                    extra = compute_nse_microstructure_features(bars, atr_pct, deliv_pct, avg_deliv_10d)
                except (ArithmeticError, ValueError):
                    skipped += 1
                    continue
                cur.execute(
                    """
                    update public.ml_feature_snapshots
                       set feature_values = feature_values || %s::jsonb
                     where id = %s
                    """,
                    (Json(extra), snap_id),
                )
                updated += 1
    return updated, skipped


def main() -> None:
    args = parse_args()
    with psycopg2.connect(args.database_url) as conn:
        updated, skipped = backfill(conn, args.market, force=args.force)
    print(json.dumps({"market": args.market, "updated": updated, "skipped": skipped}, sort_keys=True))


if __name__ == "__main__":
    main()

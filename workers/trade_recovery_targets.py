"""Advisory recovery targets & historical path profiles for still-open swing trades.

Delegates all historical analogue calculations to the shared
`pipelines/strategy_math/historical_path.py` module so Trade Ledger, Trend Continuation,
and Sector Thrust share one authoritative implementation.
"""
import json
import os
import sys
from pathlib import Path

import psycopg2

_PIPELINES_DIR = str(Path(__file__).resolve().parent.parent / "pipelines")
if _PIPELINES_DIR not in sys.path:
    sys.path.insert(0, _PIPELINES_DIR)

from strategy_math.historical_path import (  # noqa: E402
    _round_to_tick,
    compute_historical_path,
    filter_bars_before_cutoff,
    load_corporate_actions,
)


def recovery_targets(
    bars, current_price, current_atr, move_1d, move_2d, horizon,
    tick=0.05, direction="LONG", price_scale=1.0, actions=None, as_of=None,
):
    """Return an ATR objective plus the shared historical analogue path profile."""
    if current_price <= 0 or current_atr <= 0:
        return {
            "recoveryTarget": None,
            "historicalTarget": None,
            "historicalMedianTarget": None,
            "historicalDaysToPeak": None,
            "historicalTypicalPullbackPct": None,
            "historicalTypicalPullbackPrice": None,
            "historicalEndReturnPct": None,
            "high52w": None,
            "sixMonthReturnPct": None,
            "sampleSize": 0,
            "horizon": horizon,
        }
    horizon = max(2, min(int(horizon), 20))
    short = direction == "SHORT"
    recovery = _round_to_tick(max(tick, current_price - current_atr) if short else current_price + current_atr, tick)
    hp = compute_historical_path(
        bars=bars,
        current_price=current_price,
        current_atr=current_atr,
        move_1d=move_1d,
        move_2d=move_2d,
        horizon=horizon,
        tick=tick,
        direction=direction,
        price_scale=price_scale,
        actions=actions,
        as_of=as_of,
    )
    return {
        "recoveryTarget": recovery,
        "historicalTarget": hp["target60"],
        "historicalMedianTarget": hp["medianTarget"],
        "historicalDaysToPeak": hp["daysToPeak"],
        "historicalTypicalPullbackPct": hp["typicalPullbackPct"],
        "historicalTypicalPullbackPrice": hp["typicalPullbackPrice"],
        "historicalEndReturnPct": hp["endReturnPct"],
        "high52w": hp["high52w"],
        "sixMonthReturnPct": hp["sixMonthReturnPct"],
        "sampleSize": hp["sampleSize"],
        "horizon": hp["horizon"],
    }


def main():
    requests = json.loads(sys.argv[1])
    if not requests:
        print("{}")
        return
    ids = list({item["assetId"] for item in requests})
    max_cutoff = max(str(item["cutoffDate"])[:10] for item in requests)
    database_url = os.environ.get("DATABASE_URL", "postgresql://localhost:5432/investogenie")
    with psycopg2.connect(database_url) as connection, connection.cursor() as cursor:
        cursor.execute(
            """select asset_id::text,date::text,open,high,low,close,unadjusted_close
                 from public.daily_ohlcv
                where asset_id=any(%s::uuid[])
                  and date < %s::date
                order by asset_id,date desc""",
            (ids, max_cutoff),
        )
        grouped = {}
        unadj_scale = {}
        for asset_id, date, open_, high, low, close, unadj in cursor.fetchall():
            rows = grouped.setdefault(asset_id, [])
            if len(rows) < 600:
                c_val = float(close)
                rows.append((date, float(open_), float(high), float(low), c_val))
                if unadj is not None and float(unadj) > 0 and c_val > 0:
                    unadj_scale[(asset_id, date)] = float(unadj) / c_val
        india_ids = [item["assetId"] for item in requests if item["market"] == "IN"]
        actions_by_asset = load_corporate_actions(cursor, list({*india_ids}))
    output = {}
    for item in requests:
        bars = filter_bars_before_cutoff(list(reversed(grouped.get(item["assetId"], []))), item.get("cutoffDate"))
        price_scale = unadj_scale.get((item["assetId"], bars[-1][0]), 1.0) if bars else 1.0
        prior = item.get("priorClose")
        prior2 = item.get("twoSessionClose")
        current = float(item["currentPrice"])
        move_1d = ((current / float(prior)) - 1) * 100 if prior and float(prior) > 0 else None
        move_2d = ((current / float(prior2)) - 1) * 100 if prior2 and float(prior2) > 0 else None
        output[item["tradeId"]] = recovery_targets(
            bars,
            current,
            float(item["atr"]),
            move_1d,
            move_2d,
            item["horizon"],
            0.05 if item["market"] == "IN" else 0.01,
            item.get("direction", "LONG"),
            price_scale=price_scale,
            actions=actions_by_asset.get(item["assetId"]) if item["market"] == "IN" else None,
            as_of=str(item.get("cutoffDate"))[:10] if item.get("cutoffDate") else None,
        )
    print(json.dumps(output))


if __name__ == "__main__":
    main()

"""Advisory recovery targets & historical path profiles for still-open swing trades.

All target calculations live in Python. Historical analogues use only completed
paths whose full forward horizon predates the current observation.
"""
import json
import math
import os
import sys

import psycopg2


def true_range(bar, previous_close):
    return max(bar[2] - bar[3], abs(bar[2] - previous_close), abs(bar[3] - previous_close))


def percentile(values, fraction):
    ordered = sorted(values)
    if not ordered:
        return None
    position = (len(ordered) - 1) * fraction
    lower = math.floor(position)
    upper = math.ceil(position)
    if lower == upper:
        return ordered[lower]
    return ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower)


def round_to_tick(value, tick):
    return round(round(value / tick) * tick, 2)


def recovery_targets(bars, current_price, current_atr, move_1d, move_2d, horizon, tick=0.05, direction="LONG"):
    """Return an ATR objective plus historical analogue target, days-to-peak, pullback, and 52W structure."""
    empty = {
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
    if current_price <= 0 or current_atr <= 0:
        return empty

    horizon = max(2, min(int(horizon), 20))
    short = direction == "SHORT"
    recovery = round_to_tick(max(tick, current_price - current_atr) if short else current_price + current_atr, tick)
    current_atr_pct = current_atr / current_price

    # 52-week ceiling (or 52-week floor for SHORT) & 6-month (~126 trading sessions) trend return
    recent_52w = bars[-252:] if bars else []
    high_52w = None
    if recent_52w:
        high_52w = round_to_tick(
            min(b[3] for b in recent_52w) if short else max(b[2] for b in recent_52w),
            tick,
        )
    six_month_return_pct = None
    if len(bars) >= 20:
        anchor_6m = bars[max(0, len(bars) - 126)][4]
        if anchor_6m > 0:
            six_month_return_pct = round(((current_price / anchor_6m) - 1.0) * 100.0, 1)

    analogues = []
    # Each tuple is (date, open, high, low, close). The last `horizon` bars can
    # never be anchors because their future path is not fully observed.
    for index in range(15, len(bars) - horizon):
        close = bars[index][4]
        prior = bars[index - 1][4]
        prior2 = bars[index - 2][4]
        if min(close, prior, prior2) <= 0:
            continue
        ranges = [true_range(bars[j], bars[j - 1][4]) for j in range(index - 13, index + 1)]
        atr_pct = (sum(ranges) / len(ranges)) / close
        ret_1d = ((close / prior) - 1) * 100
        ret_2d = ((close / prior2) - 1) * 100
        score = (
            abs(ret_1d - (move_1d or 0)) / 2
            + abs(ret_2d - (move_2d or 0)) / 3
            + abs(atr_pct - current_atr_pct) / max(current_atr_pct, 0.005)
        )
        fwd = bars[index + 1:index + horizon + 1]
        end_close = fwd[-1][4]
        if short:
            future_fav = min(bar[3] for bar in fwd)
            future_adv = max(bar[2] for bar in fwd)
            peak_day = next(k + 1 for k, bar in enumerate(fwd) if bar[3] == future_fav)
            excursion = max(0.0, 1.0 - (future_fav / close))
            adverse = max(0.0, (future_adv / close) - 1.0)
            end_ret = (1.0 - (end_close / close)) * 100.0
        else:
            future_fav = max(bar[2] for bar in fwd)
            future_adv = min(bar[3] for bar in fwd)
            peak_day = next(k + 1 for k, bar in enumerate(fwd) if bar[2] == future_fav)
            excursion = max(0.0, (future_fav / close) - 1.0)
            adverse = max(0.0, 1.0 - (future_adv / close))
            end_ret = ((end_close / close) - 1.0) * 100.0
        analogues.append((score, excursion, peak_day, adverse, end_ret))

    nearest = sorted(analogues, key=lambda item: item[0])[:20]
    historical = None
    historical_median = None
    days_to_peak = None
    pullback_pct = None
    pullback_price = None
    end_return_pct = None

    if len(nearest) >= 12:
        forward_mfe_60 = percentile([item[1] for item in nearest], 0.60)
        forward_mfe_50 = percentile([item[1] for item in nearest], 0.50)
        med_peak_day = percentile([item[2] for item in nearest], 0.50)
        med_adverse = percentile([item[3] for item in nearest], 0.50)
        med_end_ret = percentile([item[4] for item in nearest], 0.50)

        if forward_mfe_60 is not None and forward_mfe_60 > 0:
            historical = round_to_tick(current_price * (1 - forward_mfe_60 if short else 1 + forward_mfe_60), tick)
        if forward_mfe_50 is not None and forward_mfe_50 > 0:
            historical_median = round_to_tick(current_price * (1 - forward_mfe_50 if short else 1 + forward_mfe_50), tick)
        if med_peak_day is not None:
            days_to_peak = round(med_peak_day, 1)
        if med_adverse is not None:
            pullback_pct = round(-med_adverse * 100.0, 1)
            pullback_price = round_to_tick(
                current_price * (1 + med_adverse if short else max(0.01, 1 - med_adverse)),
                tick,
            )
        if med_end_ret is not None:
            end_return_pct = round(med_end_ret, 1)

    return {
        "recoveryTarget": recovery,
        "historicalTarget": historical,
        "historicalMedianTarget": historical_median,
        "historicalDaysToPeak": days_to_peak,
        "historicalTypicalPullbackPct": pullback_pct,
        "historicalTypicalPullbackPrice": pullback_price,
        "historicalEndReturnPct": end_return_pct,
        "high52w": high_52w,
        "sixMonthReturnPct": six_month_return_pct,
        "sampleSize": len(nearest),
        "horizon": horizon,
    }


def main():
    requests = json.loads(sys.argv[1])
    ids = list({item["assetId"] for item in requests})
    database_url = os.environ.get("DATABASE_URL", "postgresql://localhost:5432/investogenie")
    with psycopg2.connect(database_url) as connection, connection.cursor() as cursor:
        cursor.execute(
            """select asset_id::text,date::text,open,high,low,close
                 from public.daily_ohlcv
                where asset_id=any(%s::uuid[])
                  and date < %s::date
                order by asset_id,date desc""",
            (ids, requests[0]["cutoffDate"]),
        )
        grouped = {}
        for asset_id, date, open_, high, low, close in cursor.fetchall():
            rows = grouped.setdefault(asset_id, [])
            if len(rows) < 600:
                rows.append((date, float(open_), float(high), float(low), float(close)))
    output = {}
    for item in requests:
        bars = list(reversed(grouped.get(item["assetId"], [])))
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
        )
    print(json.dumps(output))


if __name__ == "__main__":
    main()

"""Shared no-lookahead historical path profile engine for Trade Ledger, Mid-Way, and Sector Thrust.

Computes stock-specific analogue metrics strictly from completed prior daily bars:
- Median (50th-pct) and stretch (60th-pct) forward peak targets over `horizon` sessions
- Median trading sessions to reach peak (days-to-peak)
- Typical adverse excursion / pullback (% and price)
- Median window-end return (%)
- 52-week high ceiling, headroom %, and 6-month trend return (%)
"""
from __future__ import annotations

import math
from typing import Any


def _true_range(bar: tuple[str, float, float, float, float], previous_close: float) -> float:
    return max(bar[2] - bar[3], abs(bar[2] - previous_close), abs(bar[3] - previous_close))


def _percentile(values: list[float], fraction: float) -> float | None:
    ordered = sorted(values)
    if not ordered:
        return None
    position = (len(ordered) - 1) * fraction
    lower = math.floor(position)
    upper = math.ceil(position)
    if lower == upper:
        return ordered[lower]
    return ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower)


def _round_to_tick(value: float, tick: float) -> float:
    return round(round(value / tick) * tick, 2)


def compute_historical_path(
    bars: list[tuple[str, float, float, float, float]],
    current_price: float,
    current_atr: float | None,
    move_1d: float | None,
    move_2d: float | None,
    horizon: int = 10,
    tick: float = 0.05,
    direction: str = "LONG",
) -> dict[str, Any]:
    """Return stock-specific historical path profile from completed daily bars."""
    horizon = max(2, min(int(horizon), 20))
    short = direction == "SHORT"
    empty = {
        "medianTarget": None,
        "target60": None,
        "daysToPeak": None,
        "typicalPullbackPct": None,
        "typicalPullbackPrice": None,
        "endReturnPct": None,
        "high52w": None,
        "headroom52wPct": None,
        "sixMonthReturnPct": None,
        "sampleSize": 0,
        "horizon": horizon,
    }
    if current_price <= 0 or not bars:
        return empty

    # Fallback ATR from last 14 completed bars if caller did not pass one
    atr_val = current_atr
    if (atr_val is None or atr_val <= 0) and len(bars) >= 15:
        ranges = [_true_range(bars[j], bars[j - 1][4]) for j in range(len(bars) - 14, len(bars))]
        atr_val = sum(ranges) / len(ranges)

    recent_52w = bars[-252:]
    high_52w = _round_to_tick(
        min(b[3] for b in recent_52w) if short else max(b[2] for b in recent_52w),
        tick,
    )
    headroom_52w_pct = (
        round(((1.0 - (high_52w / current_price)) if short else ((high_52w / current_price) - 1.0)) * 100.0, 1)
        if high_52w and current_price > 0
        else None
    )
    six_month_return_pct = None
    if len(bars) >= 20:
        anchor_6m = bars[max(0, len(bars) - 126)][4]
        if anchor_6m > 0:
            six_month_return_pct = round(((current_price / anchor_6m) - 1.0) * 100.0, 1)

    if atr_val is None or atr_val <= 0:
        return {
            **empty,
            "high52w": high_52w,
            "headroom52wPct": headroom_52w_pct,
            "sixMonthReturnPct": six_month_return_pct,
        }

    current_atr_pct = atr_val / current_price
    analogues: list[tuple[float, float, int, float, float]] = []

    for index in range(15, len(bars) - horizon):
        close = bars[index][4]
        prior = bars[index - 1][4]
        prior2 = bars[index - 2][4]
        if min(close, prior, prior2) <= 0:
            continue
        ranges = [_true_range(bars[j], bars[j - 1][4]) for j in range(index - 13, index + 1)]
        atr_pct = (sum(ranges) / len(ranges)) / close
        ret_1d = ((close / prior) - 1.0) * 100.0
        ret_2d = ((close / prior2) - 1.0) * 100.0
        score = (
            abs(ret_1d - (move_1d or 0.0)) / 2.0
            + abs(ret_2d - (move_2d or 0.0)) / 3.0
            + abs(atr_pct - current_atr_pct) / max(current_atr_pct, 0.005)
        )
        fwd = bars[index + 1 : index + horizon + 1]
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
    median_target = None
    target_60 = None
    days_to_peak = None
    pullback_pct = None
    pullback_price = None
    end_return_pct = None

    if len(nearest) >= 12:
        mfe_50 = _percentile([item[1] for item in nearest], 0.50)
        mfe_60 = _percentile([item[1] for item in nearest], 0.60)
        med_peak_day = _percentile([float(item[2]) for item in nearest], 0.50)
        med_adverse = _percentile([item[3] for item in nearest], 0.50)
        med_end_ret = _percentile([item[4] for item in nearest], 0.50)

        if mfe_50 is not None and mfe_50 > 0:
            median_target = _round_to_tick(current_price * (1.0 - mfe_50 if short else 1.0 + mfe_50), tick)
        if mfe_60 is not None and mfe_60 > 0:
            target_60 = _round_to_tick(current_price * (1.0 - mfe_60 if short else 1.0 + mfe_60), tick)
        if med_peak_day is not None:
            days_to_peak = round(med_peak_day, 1)
        if med_adverse is not None:
            pullback_pct = round(-med_adverse * 100.0, 1)
            pullback_price = _round_to_tick(
                current_price * (1.0 + med_adverse if short else max(0.01, 1.0 - med_adverse)),
                tick,
            )
        if med_end_ret is not None:
            end_return_pct = round(med_end_ret, 1)

    return {
        "medianTarget": median_target,
        "target60": target_60,
        "daysToPeak": days_to_peak,
        "typicalPullbackPct": pullback_pct,
        "typicalPullbackPrice": pullback_price,
        "endReturnPct": end_return_pct,
        "high52w": high_52w,
        "headroom52wPct": headroom_52w_pct,
        "sixMonthReturnPct": six_month_return_pct,
        "sampleSize": len(nearest),
        "horizon": horizon,
    }


def enrich_assets_with_historical_path(
    conn,
    items: list[dict[str, Any]],
    market: str = "IN",
) -> dict[str, dict[str, Any]]:
    """Batch-load completed daily bars for candidate assets and compute historical path profiles."""
    if not items:
        return {}
    ids = list({str(item["assetId"]) for item in items if item.get("assetId")})
    if not ids:
        return {}
    cutoff = max(str(item["cutoffDate"]) for item in items if item.get("cutoffDate"))
    tick = 0.05 if market == "IN" else 0.01

    with conn.cursor() as cur:
        cur.execute(
            """
            select asset_id::text, date::text, open::float, high::float, low::float, close::float
              from (
                select o.asset_id, o.date, o.open, o.high, o.low, o.close,
                       row_number() over (partition by o.asset_id order by o.date desc) as rn
                  from public.daily_ohlcv o
                 where o.asset_id = any(%s::uuid[])
                   and o.date < %s::date
              ) ranked
             where rn <= 600
             order by asset_id, date asc
            """,
            (ids, cutoff),
        )
        grouped: dict[str, list[tuple[str, float, float, float, float]]] = {}
        for asset_id, dt, o, h, l, c in cur.fetchall():
            grouped.setdefault(asset_id, []).append((dt, o, h, l, c))

    out: dict[str, dict[str, Any]] = {}
    for item in items:
        aid = str(item["assetId"])
        price = float(item["currentPrice"]) if item.get("currentPrice") is not None else 0.0
        bars = grouped.get(aid, [])
        if price <= 0 or not bars:
            continue
        prior = bars[-1][4] if len(bars) >= 1 else None
        prior2 = bars[-2][4] if len(bars) >= 2 else None
        move_1d = item.get("move1dPct")
        if move_1d is None and prior and prior > 0:
            move_1d = ((price / prior) - 1.0) * 100.0
        move_2d = item.get("move2dPct")
        if move_2d is None and prior2 and prior2 > 0:
            move_2d = ((price / prior2) - 1.0) * 100.0
        out[aid] = compute_historical_path(
            bars=bars,
            current_price=price,
            current_atr=float(item["atr"]) if item.get("atr") else None,
            move_1d=float(move_1d) if move_1d is not None else None,
            move_2d=float(move_2d) if move_2d is not None else None,
            horizon=int(item.get("horizon") or 10),
            tick=tick,
            direction=str(item.get("direction") or "LONG"),
        )
    return out

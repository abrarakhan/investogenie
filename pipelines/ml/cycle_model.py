#!/usr/bin/env python3
"""Multi-year NSE/US Wave-Cycle & Accumulation ML model (read-only against Postgres).

Trains a purged walk-forward L2-regularized logistic regression classifier across
2+ years of liquid daily OHLCV history (2024-2026) to learn when institutional
pullbacks / liquidity washouts are drying up and ready to rebound (+6% before -6%
within 15 sessions, entered at next-day open, net of 30 bps round-trip costs).

Replaces waiting months on narrow breakout snapshots alone with thousands of
historical up/down inventory cycles across 1,000+ liquid stocks.
"""

from __future__ import annotations

import argparse
import json
import math
import os
from collections import defaultdict
from datetime import date
from typing import Sequence

import numpy as np

FEATURE_NAMES = (
    "dd_from_20d_high_pct",
    "dd_from_60d_high_pct",
    "days_since_20d_high",
    "dist_sma20_pct",
    "dist_sma50_pct",
    "dist_sma200_pct",
    "rsi14",
    "rsi2",
    "ibs_close",
    "volume_dryup_ratio",
    "consecutive_down_days",
    "lower_highs_5d",
    "range_contraction_5v14",
    "return_60d_pct",
)

Z_CLIP = 4.0
TARGET_UP = 0.06
STOP_DN = -0.06
HORIZON = 15
COST_RT = 0.0030
MIN_PULLBACK_PCT = -5.0


def _sma(arr: np.ndarray, period: int) -> np.ndarray:
    out = np.full(len(arr), np.nan)
    if len(arr) < period:
        return out
    cs = np.cumsum(arr)
    out[period - 1:] = (cs[period - 1:] - np.concatenate(([0.0], cs[:-period]))) / period
    return out


def _rsi(closes: np.ndarray, period: int) -> np.ndarray:
    n = len(closes)
    out = np.full(n, np.nan)
    if n <= period:
        return out
    deltas = np.diff(closes)
    gains = np.where(deltas > 0, deltas, 0.0)
    losses = np.where(deltas < 0, -deltas, 0.0)
    ag = float(np.mean(gains[:period]))
    al = float(np.mean(losses[:period]))
    out[period] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
    for i in range(period, len(deltas)):
        ag = (ag * (period - 1) + gains[i]) / period
        al = (al * (period - 1) + losses[i]) / period
        out[i + 1] = 100.0 if al == 0 else 100.0 - 100.0 / (1.0 + ag / al)
    return out


def _atr(h: np.ndarray, l: np.ndarray, c: np.ndarray, period: int) -> np.ndarray:
    tr = np.empty(len(c))
    tr[0] = h[0] - l[0]
    tr[1:] = np.maximum(h[1:] - l[1:], np.maximum(np.abs(h[1:] - c[:-1]), np.abs(l[1:] - c[:-1])))
    return _sma(tr, period)


def _roc_auc(y_true: np.ndarray, scores: np.ndarray) -> float | None:
    n_pos = int(np.sum(y_true == 1))
    n_neg = int(len(y_true) - n_pos)
    if n_pos == 0 or n_neg == 0:
        return None
    order = np.argsort(scores, kind="mergesort")
    sorted_s = scores[order]
    sorted_y = y_true[order]
    ranks = np.empty(len(scores), dtype=float)
    i = 0
    n = len(scores)
    while i < n:
        j = i
        while j + 1 < n and sorted_s[j + 1] == sorted_s[i]:
            j += 1
        ranks[i:j + 1] = 0.5 * (i + j) + 1.0
        i = j + 1
    rank_sum_pos = float(np.sum(ranks[sorted_y == 1]))
    return (rank_sum_pos - n_pos * (n_pos + 1) / 2.0) / (n_pos * n_neg)


def _brier(y_true: np.ndarray, probs: np.ndarray) -> float:
    return float(np.mean((probs - y_true) ** 2))


def fit_logistic(X: np.ndarray, y: np.ndarray, l2: float = 10.0, steps: int = 80, lr: float = 0.35):
    """Vectorized L2-regularized logistic regression with median imputation & z-clipping."""
    medians = np.nanmedian(X, axis=0)
    medians = np.where(np.isfinite(medians), medians, 0.0)
    Xf = np.where(np.isfinite(X), X, medians)
    means = np.mean(Xf, axis=0)
    stds = np.std(Xf, axis=0)
    stds = np.where(stds > 1e-8, stds, 1.0)
    Z = np.clip((Xf - means) / stds, -Z_CLIP, Z_CLIP)

    n, d = Z.shape
    w = np.zeros(d, dtype=float)
    b = 0.0
    reg = l2 / max(1.0, float(n))
    for _ in range(steps):
        logits = np.clip(Z @ w + b, -30.0, 30.0)
        p = 1.0 / (1.0 + np.exp(-logits))
        err = p - y
        grad_w = (Z.T @ err) / n + reg * w
        grad_b = float(np.mean(err))
        w -= lr * grad_w
        b -= lr * grad_b
    return {"medians": medians, "means": means, "stds": stds, "weights": w, "bias": b}


def predict_logistic(model: dict, X: np.ndarray) -> np.ndarray:
    Xf = np.where(np.isfinite(X), X, model["medians"])
    Z = np.clip((Xf - model["means"]) / model["stds"], -Z_CLIP, Z_CLIP)
    logits = np.clip(Z @ model["weights"] + model["bias"], -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-logits))


def label_cycle_bounce(
    o: np.ndarray, h: np.ndarray, l: np.ndarray, c: np.ndarray, entry_idx: int,
) -> tuple[int, float, float, float, int]:
    """Simulate +6% before -6% rebound from next-day open (conservative stop-first)."""
    entry = float(o[entry_idx])
    target_px = entry * (1.0 + TARGET_UP)
    stop_px = entry * (1.0 + STOP_DN)
    end_idx = min(len(c), entry_idx + HORIZON)
    max_up = (float(np.max(h[entry_idx:end_idx])) / entry - 1.0) * 100.0
    max_dn = (float(np.min(l[entry_idx:end_idx])) / entry - 1.0) * 100.0
    days_to_pk = int(np.argmax(h[entry_idx:end_idx])) + 1
    for k in range(entry_idx, end_idx):
        day = k - entry_idx + 1
        if day > 1 and o[k] <= stop_px:
            return 0, float(o[k] / entry - 1.0) - COST_RT, max_up, max_dn, days_to_pk
        if day > 1 and o[k] >= target_px:
            return 1, float(o[k] / entry - 1.0) - COST_RT, max_up, max_dn, days_to_pk
        if l[k] <= stop_px:
            return 0, STOP_DN - COST_RT, max_up, max_dn, days_to_pk
        if h[k] >= target_px:
            return 1, TARGET_UP - COST_RT, max_up, max_dn, days_to_pk
    final_ret = float(c[end_idx - 1] / entry - 1.0) - COST_RT
    return (1 if final_ret > 0.0 else 0), final_ret, max_up, max_dn, days_to_pk


def extract_features_at(
    i: int,
    h: np.ndarray,
    l: np.ndarray,
    c: np.ndarray,
    v: np.ndarray,
    sma20: np.ndarray,
    sma50: np.ndarray,
    sma200: np.ndarray,
    vol20: np.ndarray,
    atr5: np.ndarray,
    atr14: np.ndarray,
    rsi14: np.ndarray,
    rsi2: np.ndarray,
) -> list[float]:
    hi20_win = h[i - 19:i + 1]
    hi20 = float(np.max(hi20_win))
    hi60 = float(np.max(h[i - 59:i + 1]))
    days_since_hi20 = float(19 - int(np.argmax(hi20_win)))
    rng = float(h[i] - l[i])
    ibs = float((c[i] - l[i]) / rng) if rng > 0 else 0.5
    consec_dn = 0
    k = i
    while k > 0 and c[k] < c[k - 1] and consec_dn < 15:
        consec_dn += 1
        k -= 1
    lower_highs = sum(1 for j in range(i - 4, i + 1) if j > 0 and h[j] < h[j - 1])
    vol_dryup = float(v[i] / vol20[i]) if (np.isfinite(vol20[i]) and vol20[i] > 0) else np.nan
    atr_ratio = float(atr5[i] / atr14[i]) if (np.isfinite(atr5[i]) and np.isfinite(atr14[i]) and atr14[i] > 0) else np.nan
    return [
        float((c[i] / hi20 - 1.0) * 100.0) if hi20 > 0 else np.nan,
        float((c[i] / hi60 - 1.0) * 100.0) if hi60 > 0 else np.nan,
        days_since_hi20,
        float((c[i] / sma20[i] - 1.0) * 100.0) if np.isfinite(sma20[i]) and sma20[i] > 0 else np.nan,
        float((c[i] / sma50[i] - 1.0) * 100.0) if np.isfinite(sma50[i]) and sma50[i] > 0 else np.nan,
        float((c[i] / sma200[i] - 1.0) * 100.0) if np.isfinite(sma200[i]) and sma200[i] > 0 else np.nan,
        float(rsi14[i]),
        float(rsi2[i]),
        ibs,
        vol_dryup,
        float(consec_dn),
        float(lower_highs),
        atr_ratio,
        float((c[i] / c[i - 60] - 1.0) * 100.0) if c[i - 60] > 0 else np.nan,
    ]


def train_and_score_universe(
    universe: dict[str, dict],
    *,
    l2: float = 15.0,
    top_k: int = 15,
) -> dict:
    """Pure in-memory trainer & scorer (fully unit-testable without DB)."""
    train_X: list[list[float]] = []
    train_y: list[int] = []
    train_ret: list[float] = []
    train_dates: list[date] = []

    live_rows: list[dict] = []
    per_stock_stats: dict[str, dict] = {}

    for aid, info in universe.items():
        dates: list[date] = info["dates"]
        o = info["o"]
        h = info["h"]
        l = info["l"]
        c = info["c"]
        v = info["v"]
        n = len(c)
        if n < 210:
            continue

        sma20 = _sma(c, 20)
        sma50 = _sma(c, 50)
        sma200 = _sma(c, 200)
        vol20 = _sma(v, 20)
        atr5 = _atr(h, l, c, 5)
        atr14 = _atr(h, l, c, 14)
        rsi14 = _rsi(c, 14)
        rsi2 = _rsi(c, 2)

        stock_mfes: list[float] = []
        stock_maes: list[float] = []
        stock_dtp: list[int] = []
        stock_wins = 0
        stock_events = 0

        i = 200
        while i < n - 1:
            if not (np.isfinite(sma200[i]) and np.isfinite(atr14[i]) and atr14[i] > 0):
                i += 1
                continue
            hi20 = float(np.max(h[i - 19:i + 1]))
            dd20 = (c[i] / hi20 - 1.0) * 100.0 if hi20 > 0 else 0.0
            # Candidate condition: healthy long-term trend (above SMA200) pulled back >= 5% from 20d high
            if c[i] > sma200[i] and dd20 <= MIN_PULLBACK_PCT:
                # Skip corporate-action jumps in recent 10 bars
                if i >= 10 and np.any(np.abs(c[i - 9:i + 1] / c[i - 10:i] - 1.0) > 0.35):
                    i += 1
                    continue
                if i + 1 + HORIZON <= n:
                    # Skip corporate-action jumps in forward label window
                    if np.any(np.abs(c[i + 1:i + 1 + HORIZON] / c[i:i + HORIZON] - 1.0) > 0.35):
                        i += 1
                        continue
                    feats = extract_features_at(i, h, l, c, v, sma20, sma50, sma200, vol20, atr5, atr14, rsi14, rsi2)
                    y_val, net_r, max_up, max_dn, dtp = label_cycle_bounce(o, h, l, c, i + 1)
                    train_X.append(feats)
                    train_y.append(y_val)
                    train_ret.append(net_r)
                    train_dates.append(dates[i])
                    stock_mfes.append(max_up)
                    stock_maes.append(max_dn)
                    stock_dtp.append(dtp)
                    stock_wins += y_val
                    stock_events += 1
                    i += HORIZON  # non-overlapping per-stock cooldown
                    continue
            i += 1

        if stock_events > 0:
            per_stock_stats[aid] = {
                "events": stock_events,
                "win_rate_pct": round(100.0 * stock_wins / stock_events, 1),
                "median_bounce_pct": round(float(np.median(stock_mfes)), 1),
                "p75_bounce_pct": round(float(np.percentile(stock_mfes, 75)), 1),
                "median_further_drop_pct": round(float(np.median(stock_maes)), 1),
                "median_days_to_peak": round(float(np.median(stock_dtp)), 1),
            }

        # Score the latest completed bar if stock is currently in an uptrend pullback
        last_i = n - 1
        if np.isfinite(sma200[last_i]) and c[last_i] > sma200[last_i]:
            hi20_last = float(np.max(h[last_i - 19:last_i + 1]))
            dd20_last = (c[last_i] / hi20_last - 1.0) * 100.0 if hi20_last > 0 else 0.0
            if dd20_last <= MIN_PULLBACK_PCT and not np.any(np.abs(c[last_i - 9:last_i + 1] / c[last_i - 10:last_i] - 1.0) > 0.35):
                feats = extract_features_at(last_i, h, l, c, v, sma20, sma50, sma200, vol20, atr5, atr14, rsi14, rsi2)
                live_rows.append({
                    "asset_id": aid,
                    "ticker": info["ticker"],
                    "name": info["name"],
                    "sector": info["sector"],
                    "asof_date": dates[last_i].isoformat(),
                    "price": round(float(c[last_i]), 2),
                    "prev_high": round(float(h[last_i]), 2),
                    "sma20": round(float(sma20[last_i]), 2) if np.isfinite(sma20[last_i]) else None,
                    "sma50": round(float(sma50[last_i]), 2) if np.isfinite(sma50[last_i]) else None,
                    "sma200": round(float(sma200[last_i]), 2),
                    "dd_from_20d_high_pct": round(dd20_last, 1),
                    "volume_dryup_ratio": round(feats[9], 2) if np.isfinite(feats[9]) else None,
                    "rsi14": round(feats[6], 1) if np.isfinite(feats[6]) else None,
                    "rsi2": round(feats[7], 1) if np.isfinite(feats[7]) else None,
                    "ibs_close": round(feats[8], 2),
                    "deliv_pct": info.get("deliv_pct"),
                    "deliv_delta_10d": info.get("deliv_delta_10d"),
                    "features": feats,
                })

    if len(train_X) < 100:
        return {"verdict": "INSUFFICIENT_DATA", "samples": len(train_X), "candidates": []}

    X = np.array(train_X, dtype=float)
    y = np.array(train_y, dtype=float)
    rets = np.array(train_ret, dtype=float)
    uniq_dates = sorted(set(train_dates))
    date_arr = np.array([d.toordinal() for d in train_dates])

    # 4-fold expanding-window purged walk-forward (21 calendar days ~= 15 trading sessions purge)
    n_folds = 4
    oos_y_list: list[np.ndarray] = []
    oos_p_list: list[np.ndarray] = []
    oos_r_list: list[np.ndarray] = []
    fold_reports: list[dict] = []
    min_train_idx = max(20, int(len(uniq_dates) * 0.35))
    step = max(1, (len(uniq_dates) - min_train_idx) // n_folds)
    for f in range(n_folds):
        cut_idx = min_train_idx + f * step
        if cut_idx >= len(uniq_dates) - 5:
            break
        train_end_ord = uniq_dates[cut_idx].toordinal()
        test_start_ord = train_end_ord + 22  # strict post-15-session purge
        test_end_idx = min(len(uniq_dates) - 1, cut_idx + step + 15)
        test_end_ord = uniq_dates[test_end_idx].toordinal()
        tr_mask = date_arr <= train_end_ord
        te_mask = (date_arr >= test_start_ord) & (date_arr <= test_end_ord)
        if int(np.sum(tr_mask)) < 80 or int(np.sum(te_mask)) < 30:
            continue
        m = fit_logistic(X[tr_mask], y[tr_mask], l2=l2)
        probs = predict_logistic(m, X[te_mask])
        ty = y[te_mask]
        auc = _roc_auc(ty, probs)
        oos_y_list.append(ty)
        oos_p_list.append(probs)
        oos_r_list.append(rets[te_mask])
        fold_reports.append({
            "fold": f + 1,
            "train_n": int(np.sum(tr_mask)),
            "test_n": int(np.sum(te_mask)),
            "oos_auc": round(auc, 4) if auc is not None else None,
            "brier": round(_brier(ty, probs), 4),
        })

    if not oos_y_list:
        return {"verdict": "INSUFFICIENT_OOS", "samples": len(train_X), "candidates": []}

    oos_y = np.concatenate(oos_y_list)
    oos_p = np.concatenate(oos_p_list)
    oos_r = np.concatenate(oos_r_list)
    oos_auc = _roc_auc(oos_y, oos_p)
    oos_brier = _brier(oos_y, oos_p)
    base_rate = float(np.mean(oos_y))
    naive_brier = _brier(oos_y, np.full_like(oos_y, base_rate))

    order = np.argsort(oos_p)
    q = max(1, len(order) // 4)
    bot_idx = order[:q]
    top_idx = order[-q:]
    top_win = float(np.mean(oos_y[top_idx]))
    bot_win = float(np.mean(oos_y[bot_idx]))
    top_ret = float(np.mean(oos_r[top_idx])) * 100.0
    bot_ret = float(np.mean(oos_r[bot_idx])) * 100.0

    # Fit final model on full history to score today's pullback candidates
    final_model = fit_logistic(X, y, l2=l2)
    weights = sorted(
        [{"feature": name, "weight": round(float(w), 4)} for name, w in zip(FEATURE_NAMES, final_model["weights"])],
        key=lambda item: abs(item["weight"]),
        reverse=True,
    )

    candidates: list[dict] = []
    if live_rows:
        live_X = np.array([r["features"] for r in live_rows], dtype=float)
        live_p = predict_logistic(final_model, live_X)
        scored = []
        for row, prob in zip(live_rows, live_p):
            st = per_stock_stats.get(row["asset_id"], {})
            clean = {k: v for k, v in row.items() if k != "features"}
            clean["rebound_prob_pct"] = round(float(prob) * 100.0, 1)
            clean["stop_price"] = round(row["price"] * (1.0 + STOP_DN), 2)
            clean["target_price"] = round(row["price"] * (1.0 + TARGET_UP), 2)
            clean["historical"] = st
            # Require either drying volume or sharp pullback to highlight accumulation turns
            scored.append(clean)
        scored.sort(key=lambda r: -r["rebound_prob_pct"])
        candidates = scored[:top_k]

    validated = (
        oos_auc is not None
        and oos_auc >= 0.56
        and oos_brier < naive_brier
        and top_ret > bot_ret
    )
    return {
        "verdict": "VALIDATED_EDGE" if validated else "RESEARCH_ONLY",
        "samples": len(train_X),
        "distinct_dates": len(uniq_dates),
        "date_range": [uniq_dates[0].isoformat(), uniq_dates[-1].isoformat()],
        "base_win_rate_pct": round(base_rate * 100.0, 1),
        "oos_samples": int(len(oos_y)),
        "oos_auc": round(oos_auc, 4) if oos_auc is not None else None,
        "oos_brier": round(oos_brier, 4),
        "oos_naive_brier": round(naive_brier, 4),
        "top_quartile_win_pct": round(top_win * 100.0, 1),
        "bottom_quartile_win_pct": round(bot_win * 100.0, 1),
        "top_quartile_avg_ret_pct": round(top_ret, 2),
        "bottom_quartile_avg_ret_pct": round(bot_ret, 2),
        "folds": fold_reports,
        "top_feature_weights": weights[:10],
        "live_scored_count": len(live_rows),
        "candidates": candidates,
    }


def load_universe(database_url: str, market: str, since_date: str) -> dict[str, dict]:
    import psycopg2

    exchange_filter = "a.exchange = 'NSE'" if market == "IN" else "a.country = 'US'"
    val_floor = 50_000_000 if market == "IN" else 1_000_000
    px_floor = 50 if market == "IN" else 5

    with psycopg2.connect(database_url) as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"""
                with liquid as (
                  select o.asset_id
                    from public.daily_ohlcv o
                    join public.assets a on a.id = o.asset_id
                   where {exchange_filter}
                     and a.is_active = true
                     and o.date >= current_date - interval '90 days'
                     and a.ticker not like '%%BEES%%'
                     and a.ticker not like '%%ETF%%'
                   group by o.asset_id
                  having count(*) >= 40
                     and avg(o.close::float * o.volume::float) >= %s
                     and avg(o.close::float) >= %s
                )
                select o.asset_id::text, a.ticker, a.name, a.sector, o.date,
                       o.open::float, o.high::float, o.low::float, o.close::float, o.volume::float
                  from public.daily_ohlcv o
                  join liquid lq on lq.asset_id = o.asset_id
                  join public.assets a on a.id = o.asset_id
                 where o.date >= %s::date
                   and o.open > 0 and o.high > 0 and o.low > 0 and o.close > 0 and o.high >= o.low
                 order by o.asset_id, o.date asc
                """,
                (val_floor, px_floor, since_date),
            )
            rows = cur.fetchall()

            deliv_latest: dict[str, tuple[float | None, float | None]] = {}
            if market == "IN":
                cur.execute(
                    """
                    with d as (
                      select asset_id::text as aid, date, deliv_pct::float as dp,
                             row_number() over (partition by asset_id order by date desc) as rn
                        from public.daily_delivery_metrics
                       where date >= current_date - interval '35 days'
                         and deliv_pct is not null
                    )
                    select aid,
                           max(case when rn = 1 then dp end) as last_dp,
                           avg(dp) filter (where rn between 2 and 11) as avg10_dp
                      from d
                     where rn <= 11
                     group by aid
                    """
                )
                for aid, last_dp, avg10_dp in cur.fetchall():
                    delta = round(last_dp - avg10_dp, 1) if (last_dp is not None and avg10_dp is not None) else None
                    deliv_latest[aid] = (round(last_dp, 1) if last_dp is not None else None, delta)

    grouped: dict[str, dict] = defaultdict(lambda: {"dates": [], "o": [], "h": [], "l": [], "c": [], "v": []})
    for aid, tkr, name, sector, d, o, h, l, c, v in rows:
        g = grouped[aid]
        g["ticker"] = tkr
        g["name"] = name or tkr
        g["sector"] = sector
        g["dates"].append(d)
        g["o"].append(o)
        g["h"].append(h)
        g["l"].append(l)
        g["c"].append(c)
        g["v"].append(v)

    universe: dict[str, dict] = {}
    for aid, g in grouped.items():
        if len(g["c"]) < 210:
            continue
        dp, ddelta = deliv_latest.get(aid, (None, None))
        universe[aid] = {
            "ticker": g["ticker"],
            "name": g["name"],
            "sector": g["sector"],
            "dates": g["dates"],
            "o": np.array(g["o"], dtype=float),
            "h": np.array(g["h"], dtype=float),
            "l": np.array(g["l"], dtype=float),
            "c": np.array(g["c"], dtype=float),
            "v": np.array(g["v"], dtype=float),
            "deliv_pct": dp,
            "deliv_delta_10d": ddelta,
        }
    return universe


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL"), required=False)
    parser.add_argument("--market", choices=("IN", "US"), default="IN")
    parser.add_argument("--since", default="2024-03-01")
    parser.add_argument("--l2", type=float, default=15.0)
    parser.add_argument("--top-k", type=int, default=15)
    args = parser.parse_args()
    if not args.database_url:
        parser.error("--database-url or DATABASE_URL is required")
    return args


def main() -> None:
    args = parse_args()
    universe = load_universe(args.database_url, args.market, args.since)
    report = train_and_score_universe(universe, l2=args.l2, top_k=args.top_k)
    print(json.dumps({"market": args.market, "assets_loaded": len(universe), **report}, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()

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

DELIVERY_FEATURE_NAMES = (
    "deliv_pct",
    "deliv_delta_10d",
    "deliv_pct_vs_20d_ratio",
)

Z_CLIP = 4.0
TARGET_UP = 0.06
STOP_DN = -0.06
HORIZON = 15
COST_RT = 0.0030
MIN_PULLBACK_PCT = -5.0

# Automatic activation thresholds for joining daily_delivery_metrics into training
DELIV_MIN_DATES = 200
DELIV_MIN_SAMPLES = 2000
DELIV_MIN_COVERAGE_PCT = 60.0
DELIV_MIN_OOS_SAMPLES = 600
DELIV_MAX_LIVE_LAG_BARS = 1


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


def extract_delivery_features_at(deliv_pct: np.ndarray | None, i: int) -> list[float]:
    """Strictly causal delivery features at bar i (returns NaNs if unavailable)."""
    if deliv_pct is None or i < 0 or i >= len(deliv_pct) or not np.isfinite(deliv_pct[i]):
        return [np.nan, np.nan, np.nan]
    cur_dp = float(deliv_pct[i])
    prior10 = deliv_pct[max(0, i - 10):i]
    valid10 = prior10[np.isfinite(prior10)]
    delta10 = cur_dp - float(np.mean(valid10)) if len(valid10) >= 3 else np.nan
    prior20 = deliv_pct[max(0, i - 20):i]
    valid20 = prior20[np.isfinite(prior20)]
    avg20 = float(np.mean(valid20)) if len(valid20) >= 5 else np.nan
    ratio20 = cur_dp / avg20 if (np.isfinite(avg20) and avg20 > 1e-6) else np.nan
    return [cur_dp, delta10, ratio20]


def _run_purged_walk_forward(
    X: np.ndarray,
    y: np.ndarray,
    rets: np.ndarray,
    dates: list[date],
    *,
    l2: float,
    n_folds: int = 4,
    min_train_n: int = 80,
    min_test_n: int = 30,
) -> dict | None:
    """Expanding-window purged walk-forward logistic evaluation (22 calendar-day purge)."""
    uniq_dates = sorted(set(dates))
    if len(uniq_dates) < 25:
        return None
    date_arr = np.array([d.toordinal() for d in dates])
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
        if int(np.sum(tr_mask)) < min_train_n or int(np.sum(te_mask)) < min_test_n:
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
        return None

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

    return {
        "uniq_dates": uniq_dates,
        "oos_samples": int(len(oos_y)),
        "oos_auc": oos_auc,
        "oos_brier": oos_brier,
        "oos_naive_brier": naive_brier,
        "base_rate": base_rate,
        "top_win": top_win,
        "bot_win": bot_win,
        "top_ret": top_ret,
        "bot_ret": bot_ret,
        "folds": fold_reports,
    }


def _evaluate_delivery_trigger(
    X_base: np.ndarray,
    X_deliv: np.ndarray,
    y: np.ndarray,
    rets: np.ndarray,
    train_dates: list[date],
    deliv_dates_seen: set[date],
    *,
    l2: float,
    min_dates: int,
    min_samples: int,
    min_coverage_pct: float,
    min_oos_samples: int,
) -> tuple[dict, dict | None]:
    """Automatically decide whether delivery features have enough data and add OOS lift."""
    has_deliv = np.isfinite(X_deliv[:, 0])
    matched_samples = int(np.sum(has_deliv))
    available_dates = len(deliv_dates_seen)
    deliv_date_range = (
        [min(deliv_dates_seen).isoformat(), max(deliv_dates_seen).isoformat()]
        if deliv_dates_seen
        else None
    )

    # Coverage within the delivery date span (ignores older pre-delivery OHLCV history)
    if deliv_dates_seen:
        min_dd = min(deliv_dates_seen)
        max_dd = max(deliv_dates_seen)
        in_window = sum(1 for d in train_dates if min_dd <= d <= max_dd)
        window_coverage_pct = round(100.0 * matched_samples / in_window, 1) if in_window > 0 else 0.0
    else:
        in_window = 0
        window_coverage_pct = 0.0

    progress_pct = round(
        min(
            100.0,
            min(
                available_dates / max(1, min_dates),
                matched_samples / max(1, min_samples),
            ) * 100.0,
        ),
        1,
    )

    base_block = {
        "status": "COLLECTING_DATA",
        "active": False,
        "available_dates": available_dates,
        "required_dates": min_dates,
        "matched_samples": matched_samples,
        "required_samples": min_samples,
        "window_samples": in_window,
        "window_coverage_pct": window_coverage_pct,
        "required_coverage_pct": min_coverage_pct,
        "progress_pct": progress_pct,
        "date_range": deliv_date_range,
        "features": list(DELIVERY_FEATURE_NAMES),
    }

    if (
        available_dates < min_dates
        or matched_samples < min_samples
        or window_coverage_pct < min_coverage_pct
    ):
        return base_block, None

    # Apples-to-apples purged walk-forward comparison on the exact same delivery-covered rows
    sub_idx = np.where(has_deliv)[0]
    sub_base = X_base[sub_idx]
    sub_full = np.hstack([sub_base, X_deliv[sub_idx]])
    sub_y = y[sub_idx]
    sub_r = rets[sub_idx]
    sub_dates = [train_dates[int(k)] for k in sub_idx]

    eval_base = _run_purged_walk_forward(sub_base, sub_y, sub_r, sub_dates, l2=l2)
    eval_full = _run_purged_walk_forward(sub_full, sub_y, sub_r, sub_dates, l2=l2)
    if eval_base is None or eval_full is None or eval_full["oos_samples"] < min_oos_samples:
        base_block["reason"] = "Insufficient purged OOS samples in delivery window"
        base_block["oos_samples"] = eval_full["oos_samples"] if eval_full else 0
        base_block["required_oos_samples"] = min_oos_samples
        return base_block, None

    auc_base = eval_base["oos_auc"]
    auc_full = eval_full["oos_auc"]
    brier_base = eval_base["oos_brier"]
    brier_full = eval_full["oos_brier"]
    auc_gain = (auc_full - auc_base) if (auc_full is not None and auc_base is not None) else None
    brier_gain = brier_base - brier_full

    promoted = (
        auc_full is not None
        and auc_base is not None
        and auc_full > auc_base
        and brier_full <= brier_base
    )

    base_block["comparison"] = {
        "oos_samples": eval_full["oos_samples"],
        "ohlcv_only_oos_auc": round(auc_base, 4) if auc_base is not None else None,
        "with_delivery_oos_auc": round(auc_full, 4) if auc_full is not None else None,
        "auc_delta": round(auc_gain, 4) if auc_gain is not None else None,
        "ohlcv_only_brier": round(brier_base, 4),
        "with_delivery_brier": round(brier_full, 4),
        "brier_improvement": round(brier_gain, 4),
        "with_delivery_top_q_win_pct": round(eval_full["top_win"] * 100.0, 1),
        "with_delivery_bot_q_win_pct": round(eval_full["bot_win"] * 100.0, 1),
        "with_delivery_top_q_ret_pct": round(eval_full["top_ret"], 2),
        "with_delivery_bot_q_ret_pct": round(eval_full["bot_ret"], 2),
    }

    if not promoted:
        base_block["status"] = "EVALUATED_REJECTED"
        base_block["reason"] = "Delivery features did not improve paired OOS AUC and Brier"
        return base_block, None

    model = fit_logistic(sub_full, sub_y, l2=l2)
    full_names = list(FEATURE_NAMES) + list(DELIVERY_FEATURE_NAMES)
    weights = sorted(
        [{"feature": name, "weight": round(float(w), 4)} for name, w in zip(full_names, model["weights"])],
        key=lambda item: abs(item["weight"]),
        reverse=True,
    )
    base_block["status"] = "ACTIVE"
    base_block["active"] = True
    return base_block, {
        "model": model,
        "eval": eval_full,
        "weights": weights,
    }


def train_and_score_universe(
    universe: dict[str, dict],
    *,
    l2: float = 15.0,
    top_k: int = 15,
    deliv_min_dates: int = DELIV_MIN_DATES,
    deliv_min_samples: int = DELIV_MIN_SAMPLES,
    deliv_min_coverage_pct: float = DELIV_MIN_COVERAGE_PCT,
    deliv_min_oos_samples: int = DELIV_MIN_OOS_SAMPLES,
) -> dict:
    """Pure in-memory trainer & scorer (fully unit-testable without DB)."""
    train_X: list[list[float]] = []
    train_D: list[list[float]] = []
    train_y: list[int] = []
    train_ret: list[float] = []
    train_dates: list[date] = []
    deliv_dates_seen: set[date] = set()

    live_rows: list[dict] = []
    per_stock_stats: dict[str, dict] = {}

    for aid, info in universe.items():
        dates: list[date] = info["dates"]
        o = info["o"]
        h = info["h"]
        l = info["l"]
        c = info["c"]
        v = info["v"]
        deliv_series: np.ndarray | None = info.get("deliv_series")
        n = len(c)
        if n < 210:
            continue

        if deliv_series is not None:
            for d_obj, dp_val in zip(dates, deliv_series):
                if np.isfinite(dp_val):
                    deliv_dates_seen.add(d_obj)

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
                    dfeats = extract_delivery_features_at(deliv_series, i)
                    y_val, net_r, max_up, max_dn, dtp = label_cycle_bounce(o, h, l, c, i + 1)
                    train_X.append(feats)
                    train_D.append(dfeats)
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
                # Strict up-to-1-bar lag for live scoring (bhavcopy posts post-close)
                score_dfeats = [np.nan, np.nan, np.nan]
                deliv_lag: int | None = None
                if deliv_series is not None:
                    for lag in range(0, DELIV_MAX_LIVE_LAG_BARS + 1):
                        idx = last_i - lag
                        if idx >= 0 and np.isfinite(deliv_series[idx]):
                            score_dfeats = extract_delivery_features_at(deliv_series, idx)
                            deliv_lag = lag
                            break
                # Display delivery snapshot (latest finite reading within 5 bars, else precomputed fallback)
                disp_dp = info.get("deliv_pct")
                disp_delta = info.get("deliv_delta_10d")
                if deliv_series is not None:
                    for lag in range(0, min(5, n)):
                        idx = last_i - lag
                        if np.isfinite(deliv_series[idx]):
                            d_disp = extract_delivery_features_at(deliv_series, idx)
                            disp_dp = round(d_disp[0], 1) if np.isfinite(d_disp[0]) else None
                            disp_delta = round(d_disp[1], 1) if np.isfinite(d_disp[1]) else None
                            break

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
                    "deliv_pct": disp_dp,
                    "deliv_delta_10d": disp_delta,
                    "deliv_asof_lag": deliv_lag,
                    "features": feats,
                    "deliv_features": score_dfeats,
                })

    if len(train_X) < 100:
        return {"verdict": "INSUFFICIENT_DATA", "samples": len(train_X), "candidates": []}

    X = np.array(train_X, dtype=float)
    D = np.array(train_D, dtype=float)
    y = np.array(train_y, dtype=float)
    rets = np.array(train_ret, dtype=float)

    base_eval = _run_purged_walk_forward(X, y, rets, train_dates, l2=l2)
    if base_eval is None:
        return {"verdict": "INSUFFICIENT_OOS", "samples": len(train_X), "candidates": []}

    # Fit final OHLCV-only model on full history
    final_ohlcv_model = fit_logistic(X, y, l2=l2)
    ohlcv_weights = sorted(
        [{"feature": name, "weight": round(float(w), 4)} for name, w in zip(FEATURE_NAMES, final_ohlcv_model["weights"])],
        key=lambda item: abs(item["weight"]),
        reverse=True,
    )

    # Automatic daily_delivery_metrics trigger & paired OOS evaluation
    delivery_block, delivery_winner = _evaluate_delivery_trigger(
        X, D, y, rets, train_dates, deliv_dates_seen,
        l2=l2,
        min_dates=deliv_min_dates,
        min_samples=deliv_min_samples,
        min_coverage_pct=deliv_min_coverage_pct,
        min_oos_samples=deliv_min_oos_samples,
    )

    active_model_name = "OHLCV_DELIVERY" if delivery_winner is not None else "OHLCV_ONLY"
    active_eval = delivery_winner["eval"] if delivery_winner is not None else base_eval
    active_weights = delivery_winner["weights"] if delivery_winner is not None else ohlcv_weights
    uniq_dates = active_eval["uniq_dates"]

    candidates: list[dict] = []
    if live_rows:
        live_X = np.array([r["features"] for r in live_rows], dtype=float)
        base_probs = predict_logistic(final_ohlcv_model, live_X)
        deliv_probs = None
        if delivery_winner is not None:
            live_full = np.hstack([live_X, np.array([r["deliv_features"] for r in live_rows], dtype=float)])
            deliv_probs = predict_logistic(delivery_winner["model"], live_full)

        scored = []
        for idx, row in enumerate(live_rows):
            has_live_deliv = delivery_winner is not None and np.isfinite(row["deliv_features"][0])
            prob = float(deliv_probs[idx]) if (has_live_deliv and deliv_probs is not None) else float(base_probs[idx])
            st = per_stock_stats.get(row["asset_id"], {})
            clean = {k: v for k, v in row.items() if k not in ("features", "deliv_features")}
            clean["model_used"] = "OHLCV_DELIVERY" if has_live_deliv else "OHLCV_ONLY"
            clean["rebound_prob_pct"] = round(prob * 100.0, 1)
            clean["stop_price"] = round(row["price"] * (1.0 + STOP_DN), 2)
            clean["target_price"] = round(row["price"] * (1.0 + TARGET_UP), 2)
            clean["historical"] = st
            scored.append(clean)
        scored.sort(key=lambda r: -r["rebound_prob_pct"])
        candidates = scored[:top_k]

    oos_auc = active_eval["oos_auc"]
    oos_brier = active_eval["oos_brier"]
    naive_brier = active_eval["oos_naive_brier"]
    validated = (
        oos_auc is not None
        and oos_auc >= 0.56
        and oos_brier < naive_brier
        and active_eval["top_ret"] > active_eval["bot_ret"]
    )
    return {
        "verdict": "VALIDATED_EDGE" if validated else "RESEARCH_ONLY",
        "active_model": active_model_name,
        "samples": len(train_X),
        "distinct_dates": len(uniq_dates),
        "date_range": [uniq_dates[0].isoformat(), uniq_dates[-1].isoformat()],
        "base_win_rate_pct": round(active_eval["base_rate"] * 100.0, 1),
        "oos_samples": active_eval["oos_samples"],
        "oos_auc": round(oos_auc, 4) if oos_auc is not None else None,
        "oos_brier": round(oos_brier, 4),
        "oos_naive_brier": round(naive_brier, 4),
        "top_quartile_win_pct": round(active_eval["top_win"] * 100.0, 1),
        "bottom_quartile_win_pct": round(active_eval["bot_win"] * 100.0, 1),
        "top_quartile_avg_ret_pct": round(active_eval["top_ret"], 2),
        "bottom_quartile_avg_ret_pct": round(active_eval["bot_ret"], 2),
        "folds": active_eval["folds"],
        "top_feature_weights": active_weights[:10],
        "ohlcv_baseline": {
            "samples": len(train_X),
            "distinct_dates": len(base_eval["uniq_dates"]),
            "date_range": [base_eval["uniq_dates"][0].isoformat(), base_eval["uniq_dates"][-1].isoformat()],
            "oos_samples": base_eval["oos_samples"],
            "oos_auc": round(base_eval["oos_auc"], 4) if base_eval["oos_auc"] is not None else None,
            "oos_brier": round(base_eval["oos_brier"], 4),
            "oos_naive_brier": round(base_eval["oos_naive_brier"], 4),
        },
        "delivery_model": delivery_block,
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

            deliv_by_asset_date: dict[str, dict[date, float]] = defaultdict(dict)
            if market == "IN":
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
                    select d.asset_id::text, d.date, d.deliv_pct::float
                      from public.daily_delivery_metrics d
                      join liquid lq on lq.asset_id = d.asset_id
                     where d.date >= %s::date
                       and d.deliv_pct is not null
                       and not d.is_etf
                    """,
                    (val_floor, px_floor, since_date),
                )
                for aid, d, dp in cur.fetchall():
                    deliv_by_asset_date[aid][d] = dp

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
        asset_deliv = deliv_by_asset_date.get(aid)
        deliv_series = None
        if asset_deliv:
            deliv_series = np.array([asset_deliv.get(d, np.nan) for d in g["dates"]], dtype=float)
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
            "deliv_series": deliv_series,
        }
    return universe


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL"), required=False)
    parser.add_argument("--market", choices=("IN", "US"), default="IN")
    parser.add_argument("--since", default="2024-03-01")
    parser.add_argument("--l2", type=float, default=15.0)
    parser.add_argument("--top-k", type=int, default=15)
    parser.add_argument("--deliv-min-dates", type=int, default=DELIV_MIN_DATES)
    parser.add_argument("--deliv-min-samples", type=int, default=DELIV_MIN_SAMPLES)
    parser.add_argument("--deliv-min-coverage", type=float, default=DELIV_MIN_COVERAGE_PCT)
    parser.add_argument("--deliv-min-oos-samples", type=int, default=DELIV_MIN_OOS_SAMPLES)
    args = parser.parse_args()
    if not args.database_url:
        parser.error("--database-url or DATABASE_URL is required")
    return args


def main() -> None:
    args = parse_args()
    universe = load_universe(args.database_url, args.market, args.since)
    report = train_and_score_universe(
        universe,
        l2=args.l2,
        top_k=args.top_k,
        deliv_min_dates=args.deliv_min_dates,
        deliv_min_samples=args.deliv_min_samples,
        deliv_min_coverage_pct=args.deliv_min_coverage,
        deliv_min_oos_samples=args.deliv_min_oos_samples,
    )
    print(json.dumps({"market": args.market, "assets_loaded": len(universe), **report}, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()

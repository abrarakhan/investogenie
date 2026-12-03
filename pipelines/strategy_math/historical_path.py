"""Shared no-lookahead historical path profile engine for Trade Ledger, Mid-Way, and Sector Thrust.

Computes stock-specific analogue metrics strictly from completed prior daily bars:
- Median (50th-pct) and stretch (60th-pct) forward peak targets over `horizon` sessions
  selected with minimum bar spacing so consecutive days of the same rally are not double-counted
- Median trading sessions to reach peak (days-to-peak)
- Typical adverse excursion / pullback (% and price)
- Median window-end return (%)
- Split-safe 52-week high ceiling, headroom %, and 6-month trend return (%)
"""
from __future__ import annotations

import math
import sys
from contextlib import contextmanager
from datetime import date
from typing import Any

UNEXPLAINED_SPLIT_DROPS_COUNT = 0
STALE_VERDICTS_COUNT = 0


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


def _normalize_split_bars(
    bars: list[tuple[str, float, float, float, float]],
    price_scale: float = 1.0,
) -> tuple[list[tuple[str, float, float, float, float]], list[tuple[str, float]]]:
    """Align historical bars to the live quote's unadjusted price scale.

    Returns (normalized_bars, heuristic_jumps) where `heuristic_jumps` lists any
    unexplained downward split discontinuities (`ratio <= 0.55`) caught by the
    fallback price heuristic (indicating a possible missing corporate_actions row).
    """
    if not bars:
        return [], []
    if price_scale != 1.0 and price_scale > 0 and math.isfinite(price_scale):
        return [
            (dt, o * price_scale, h * price_scale, l * price_scale, c * price_scale)
            for dt, o, h, l, c in bars
        ], []
    if len(bars) < 2:
        return list(bars), []
    out = list(bars)
    cum_factor = 1.0
    jumps: list[tuple[str, float]] = []
    # Walk backwards from most recent bar using unmutated `bars` so ratios are never double-counted
    for i in range(len(bars) - 1, 0, -1):
        prev_c = bars[i - 1][4]
        curr_o = bars[i][1] if bars[i][1] > 0 else bars[i][4]
        if prev_c > 0 and curr_o > 0:
            ratio = curr_o / prev_c
            if ratio <= 0.55:
                cum_factor *= ratio
                jumps.append((str(bars[i][0])[:10], round(ratio, 4)))
        if cum_factor != 1.0:
            dt, o, h, l, c = bars[i - 1]
            out[i - 1] = (dt, o * cum_factor, h * cum_factor, l * cum_factor, c * cum_factor)
    return out, jumps


def filter_bars_before_cutoff(
    bars: list[tuple[str, float, float, float, float]],
    cutoff_date: str | None,
) -> list[tuple[str, float, float, float, float]]:
    """Strictly exclude bars on or after an asset's own cutoff_date (no lookahead)."""
    if not cutoff_date:
        return bars
    cut = str(cutoff_date)[:10]
    return [b for b in bars if str(b[0])[:10] < cut]


# A known corporate action is applied only when the bars around its ex-date clearly show whether the
# stored series is on the old (unadjusted) scale or already adjusted. Both distances are |ln| of the
# ex-date price ratio from the two hypotheses; the winner must be decisive and must itself be plausible.
ACTION_MIN_RATIO_LOG = 0.15   # ignore |ln(share_ratio)| below this (<~1.16x); indistinguishable from noise
ACTION_DECISIVE_MARGIN = 0.03  # the two hypotheses must differ by at least this much in ln-distance
ACTION_MAX_LOG_DISTANCE = 0.15  # the winning hypothesis must fit the observed ex-date move this well


def _price_evidence(bars, index: int, post_ref: float, ratio: float) -> str | None:
    """Decisive price-only reading of an ex-date: 'UNADJUSTED', 'ADJUSTED', or None if unclear."""
    if abs(math.log(ratio)) < ACTION_MIN_RATIO_LOG:
        return None  # small ratios are indistinguishable from an ordinary ex-date move
    prior_close = bars[index - 1][4]
    if prior_close <= 0 or post_ref <= 0:
        return None
    observed = post_ref / prior_close
    dist_unadjusted = abs(math.log(observed * ratio))
    dist_adjusted = abs(math.log(observed))
    best = min(dist_unadjusted, dist_adjusted)
    if abs(dist_unadjusted - dist_adjusted) < ACTION_DECISIVE_MARGIN or best > ACTION_MAX_LOG_DISTANCE:
        return None
    return "UNADJUSTED" if dist_unadjusted < dist_adjusted else "ADJUSTED"


def apply_corporate_actions(
    bars: list[tuple[str, float, float, float, float]],
    actions: list[tuple] | None,
    current_price: float | None = None,
    as_of: str | None = None,
    label: str | None = None,
) -> tuple[list[tuple[str, float, float, float, float]], bool]:
    """Put bars on one price scale using known share-count changes.

    `actions` are (ex_date, share_ratio) or (ex_date, share_ratio, bars_verdict) tuples.
    When `bars_verdict` was pre-verified against Yahoo's split-adjusted Close using the
    ratio-of-ratios test:
    - 'UNADJUSTED' -> divide earlier bars by share_ratio (works even for small 1.05x/1.125x bonuses)
    - 'ADJUSTED'   -> leave earlier bars untouched (never double-adjust)
    Otherwise, falls back to the price-only ex-date discontinuity check.
    """
    global STALE_VERDICTS_COUNT
    if not bars or not actions:
        return list(bars), False
    factors = [1.0] * len(bars)
    ambiguous = False
    for action in sorted(actions, key=lambda a: str(a[0])):
        ex_date = action[0]
        ratio = action[1]
        verdict = action[2] if len(action) >= 3 else None
        if not (isinstance(ratio, (int, float)) and math.isfinite(ratio) and ratio > 0):
            continue
        ex = str(ex_date)[:10]
        index = next((i for i, bar in enumerate(bars) if str(bar[0])[:10] >= ex), None)
        if index is None:
            if not (current_price and current_price > 0 and as_of and ex <= str(as_of)[:10]):
                continue  # ex-date is still in the future relative to the data
            index = len(bars)
            post_ref = float(current_price)
        elif index == 0:
            continue  # no earlier bars to adjust
        else:
            post_ref = bars[index][1] if bars[index][1] > 0 else bars[index][4]

        # Stored cross-feed verdict is decisive even for small bonus ratios (< 1.16x), unless
        # the bars now contradict it decisively (history rebuilt since the verdict was stored).
        if verdict in ("ADJUSTED", "UNADJUSTED"):
            evidence = _price_evidence(bars, index, post_ref, ratio)
            if evidence is None or evidence == verdict:
                if verdict == "UNADJUSTED":
                    for j in range(index):
                        factors[j] /= ratio
                continue
            STALE_VERDICTS_COUNT += 1
            print(
                f"[historical-path] stale_verdict count={STALE_VERDICTS_COUNT} asset={label or 'unknown'} "
                f"ex={ex} ratio={ratio} stored={verdict} price_evidence={evidence}",
                file=sys.stderr,
            )
            verdict = None  # fall through to the price-only rule below

        if abs(math.log(ratio)) < ACTION_MIN_RATIO_LOG:
            continue
        prior_close = bars[index - 1][4]
        if prior_close <= 0 or post_ref <= 0:
            ambiguous = True
            continue
        observed = post_ref / prior_close
        dist_unadjusted = abs(math.log(observed * ratio))  # fell by ~share_ratio
        dist_adjusted = abs(math.log(observed))  # no jump
        best = min(dist_unadjusted, dist_adjusted)
        if abs(dist_unadjusted - dist_adjusted) < ACTION_DECISIVE_MARGIN or best > ACTION_MAX_LOG_DISTANCE:
            ambiguous = True
            continue
        if dist_unadjusted < dist_adjusted:
            for j in range(index):
                factors[j] /= ratio
    if all(f == 1.0 for f in factors):
        return list(bars), ambiguous
    return [
        (dt, o * f, h * f, l * f, c * f) for (dt, o, h, l, c), f in zip(bars, factors)
    ], ambiguous


def _nearest_action_hint(jump_date, actions: list[tuple] | None) -> str | None:
    """Describe the stored action closest to an unexplained drop, flagging likely mis-dated ones."""
    if not actions:
        return None
    try:
        jd = date.fromisoformat(str(jump_date)[:10])
        best = min(actions, key=lambda a: abs((date.fromisoformat(str(a[0])[:10]) - jd).days))
        offset = (date.fromisoformat(str(best[0])[:10]) - jd).days
    except (ValueError, TypeError):
        return None
    note = " possibly_misdated" if abs(offset) > 5 else ""
    return f"{str(best[0])[:10]} ratio={best[1]} offset={offset}d{note}"


def load_corporate_actions(cur, asset_ids: list[str]) -> dict[str, list[tuple[str, float, str | None]]]:
    """Return {asset_id: [(ex_date, share_ratio, bars_verdict), ...]} for the given assets."""
    if not asset_ids:
        return {}
    cur.execute(
        """
        select asset_id::text, ex_date::text, share_ratio::float, bars_verdict
          from public.corporate_actions
         where asset_id = any(%s::uuid[])
         order by asset_id, ex_date
        """,
        (asset_ids,),
    )
    out: dict[str, list[tuple[str, float, str | None]]] = {}
    for asset_id, ex_date, ratio, verdict in cur.fetchall():
        out.setdefault(asset_id, []).append((ex_date, float(ratio), verdict))
    return out


def compute_historical_path(
    bars: list[tuple[str, float, float, float, float]],
    current_price: float,
    current_atr: float | None,
    move_1d: float | None,
    move_2d: float | None,
    horizon: int = 10,
    tick: float = 0.05,
    direction: str = "LONG",
    price_scale: float = 1.0,
    actions: list[tuple] | None = None,
    as_of: str | None = None,
    asset_label: str | None = None,
) -> dict[str, Any]:
    """Return stock-specific historical path profile from completed daily bars."""
    global UNEXPLAINED_SPLIT_DROPS_COUNT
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

    orig_last_close = bars[-1][4]
    # Known splits/bonuses first (exact, evidence-checked); the price-jump heuristic below only
    # catches what is left, e.g. a large split missing from the corporate-actions table.
    bars, actions_ambiguous = apply_corporate_actions(
        bars, actions, current_price=current_price, as_of=as_of, label=asset_label
    )
    if actions_ambiguous:
        return {**empty, "withheldReason": "corporate_action_ambiguous"}

    norm_bars, heuristic_jumps = _normalize_split_bars(bars, price_scale=price_scale)
    if heuristic_jumps:
        UNEXPLAINED_SPLIT_DROPS_COUNT += len(heuristic_jumps)
        tag = asset_label or "unknown"
        hints = [h for h in (_nearest_action_hint(d, actions) for d, _ in heuristic_jumps) if h]
        print(
            f"[historical-path] unexplained_split_drop count={UNEXPLAINED_SPLIT_DROPS_COUNT} "
            f"asset={tag} jumps={heuristic_jumps} (no matching corporate_actions row)"
            + (f" nearest_action={hints}" if hints else ""),
            file=sys.stderr,
        )
    last_bar_rescaled = orig_last_close > 0 and abs((norm_bars[-1][4] / orig_last_close) - 1.0) > 1e-6

    # Recompute 1D/2D returns from adjusted bars when omitted or when the last bar was rescaled
    # (e.g., an ex-split date today) so analogue matching never sees a phantom -50% split drop.
    eff_move_1d = move_1d
    eff_move_2d = move_2d
    if (eff_move_1d is None or last_bar_rescaled) and norm_bars[-1][4] > 0:
        eff_move_1d = ((current_price / norm_bars[-1][4]) - 1.0) * 100.0
    if (eff_move_2d is None or last_bar_rescaled) and len(norm_bars) >= 2 and norm_bars[-2][4] > 0:
        eff_move_2d = ((current_price / norm_bars[-2][4]) - 1.0) * 100.0

    # Guard against live quote vs adjusted-bar scale mismatch (e.g. >40% single-day unadjusted split gap)
    last_bar_close = norm_bars[-1][4]
    scale_consistent = (
        last_bar_close > 0
        and 0.60 <= (current_price / last_bar_close) <= 1.65
    )

    atr_val = current_atr
    if (atr_val is None or atr_val <= 0) and len(norm_bars) >= 15:
        ranges = [_true_range(norm_bars[j], norm_bars[j - 1][4]) for j in range(len(norm_bars) - 14, len(norm_bars))]
        atr_val = sum(ranges) / len(ranges)

    high_52w = None
    headroom_52w_pct = None
    six_month_return_pct = None
    if scale_consistent:
        recent_52w = norm_bars[-252:]
        high_52w = _round_to_tick(
            min(b[3] for b in recent_52w) if short else max(b[2] for b in recent_52w),
            tick,
        )
        if high_52w and current_price > 0:
            headroom_52w_pct = round(
                ((1.0 - (high_52w / current_price)) if short else ((high_52w / current_price) - 1.0)) * 100.0,
                1,
            )
        if len(norm_bars) >= 20:
            anchor_6m = norm_bars[max(0, len(norm_bars) - 126)][4]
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
    candidates: list[tuple[float, int, float, int, float, float]] = []

    for index in range(15, len(norm_bars) - horizon):
        close = norm_bars[index][4]
        prior = norm_bars[index - 1][4]
        prior2 = norm_bars[index - 2][4]
        if min(close, prior, prior2) <= 0:
            continue
        ranges = [_true_range(norm_bars[j], norm_bars[j - 1][4]) for j in range(index - 13, index + 1)]
        atr_pct = (sum(ranges) / len(ranges)) / close
        ret_1d = ((close / prior) - 1.0) * 100.0
        ret_2d = ((close / prior2) - 1.0) * 100.0
        score = (
            abs(ret_1d - (eff_move_1d or 0.0)) / 2.0
            + abs(ret_2d - (eff_move_2d or 0.0)) / 3.0
            + abs(atr_pct - current_atr_pct) / max(current_atr_pct, 0.005)
        )
        fwd = norm_bars[index + 1 : index + horizon + 1]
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
        candidates.append((score, index, excursion, peak_day, adverse, end_ret))

    # Select up to 20 closest analogues with minimum spacing so consecutive days don't overlap heavily
    min_spacing = max(3, horizon // 2)
    nearest: list[tuple[float, int, float, int, float, float]] = []
    chosen_indices: list[int] = []
    for cand in sorted(candidates, key=lambda item: item[0]):
        idx = cand[1]
        if any(abs(idx - prev_idx) < min_spacing for prev_idx in chosen_indices):
            continue
        nearest.append(cand)
        chosen_indices.append(idx)
        if len(nearest) >= 20:
            break

    median_target = None
    target_60 = None
    days_to_peak = None
    pullback_pct = None
    pullback_price = None
    end_return_pct = None

    if len(nearest) >= 12:
        mfe_50 = _percentile([item[2] for item in nearest], 0.50)
        mfe_60 = _percentile([item[2] for item in nearest], 0.60)
        med_peak_day = _percentile([float(item[3]) for item in nearest], 0.50)
        med_adverse = _percentile([item[4] for item in nearest], 0.50)
        med_end_ret = _percentile([item[5] for item in nearest], 0.50)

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


@contextmanager
def historical_path_savepoint(conn):
    """A failed optional query must leave the core scanner transaction usable."""
    with conn.cursor() as cur:
        cur.execute("savepoint historical_path")
        try:
            yield
        except Exception:
            cur.execute("rollback to savepoint historical_path")
            raise
        finally:
            cur.execute("release savepoint historical_path")


def enrich_assets_with_historical_path(
    conn,
    items: list[dict[str, Any]],
    market: str = "IN",
) -> dict[str, dict[str, Any]]:
    """Batch-load completed daily bars and strictly filter each asset to its own cutoffDate."""
    if not items:
        return {}
    cutoffs_by_asset: dict[str, str] = {}
    for item in items:
        aid = item.get("assetId")
        cutoff = item.get("cutoffDate")
        if aid and cutoff:
            key = str(aid)
            val = str(cutoff)[:10]
            if key not in cutoffs_by_asset or val > cutoffs_by_asset[key]:
                cutoffs_by_asset[key] = val
    if not cutoffs_by_asset:
        return {}
    ids = list(cutoffs_by_asset)
    tick = 0.05 if market == "IN" else 0.01

    with conn.cursor() as cur:
        cur.execute(
            """
            select requested.asset_id::text, bar.date::text, bar.open::float, bar.high::float,
                   bar.low::float, bar.close::float, bar.unadjusted_close::float
              from unnest(%s::uuid[], %s::date[]) as requested(asset_id, cutoff)
              cross join lateral (
                select o.date, o.open, o.high, o.low, o.close, o.unadjusted_close
                  from public.daily_ohlcv o
                 where o.asset_id = requested.asset_id and o.date < requested.cutoff
                 order by o.date desc
                 limit 600
              ) bar
             order by requested.asset_id, bar.date
            """,
            (ids, list(cutoffs_by_asset.values())),
        )
        grouped: dict[str, list[tuple[str, float, float, float, float]]] = {}
        unadj_by_asset_date: dict[tuple[str, str], float] = {}
        for asset_id, dt, o, h, l, c, unadj in cur.fetchall():
            grouped.setdefault(asset_id, []).append((dt, o, h, l, c))
            if unadj is not None and unadj > 0 and c > 0:
                unadj_by_asset_date[(asset_id, dt)] = float(unadj) / float(c)
        # India bars mix raw bhavcopy with feed-adjusted history; US bars are already adjusted via
        # unadjusted_close, so known actions are applied to India only (never double-adjust).
        actions_by_asset = load_corporate_actions(cur, ids) if market == "IN" else {}

    out: dict[str, dict[str, Any]] = {}
    for item in items:
        aid = str(item.get("assetId") or "")
        item_cutoff = item.get("cutoffDate")
        if not aid or not item_cutoff:
            continue
        price = float(item["currentPrice"]) if item.get("currentPrice") is not None else 0.0
        # Enforce each asset's own cutoffDate so mixed-date batches never leak future bars
        bars = filter_bars_before_cutoff(grouped.get(aid, []), str(item_cutoff))
        if price <= 0 or not bars:
            continue
        price_scale = unadj_by_asset_date.get((aid, bars[-1][0]), 1.0)
        move_1d = item.get("move1dPct")
        move_2d = item.get("move2dPct")
        out[aid] = compute_historical_path(
            bars=bars,
            current_price=price,
            current_atr=float(item["atr"]) if item.get("atr") else None,
            move_1d=float(move_1d) if move_1d is not None else None,
            move_2d=float(move_2d) if move_2d is not None else None,
            horizon=int(item.get("horizon") or 10),
            tick=tick,
            direction=str(item.get("direction") or "LONG"),
            price_scale=price_scale,
            actions=actions_by_asset.get(aid),
            as_of=str(item_cutoff)[:10],
            asset_label=str(item.get("ticker") or aid[:8]),
        )
    return out

#!/usr/bin/env python3
"""Reproducible shadow strategy replay, 2x2 ablation, and promotion readiness engine.

Read-only against Postgres. Never modifies live scanner gates or Trade Ledger exits.
Enforces:
  1. Daily mark-to-market equity & drawdown across every open session, with conservative
     execution order (same-day exits never fund same-day entries).
  2. Exact baseline parity with pipelines/ml/labeler.py (projected_trail, trailing_distance,
     expected_days, tick rounding) + hard parity gate (<= 0.25% mean abs drift).
  3. Train-only arm selection, outcome-date purging (asof_date > max_train_exit_date),
     and single evaluation of the frozen arm on the untouched OOS window.
  4. Capture-time point-in-time feature cutoffs (intraday captures strictly use date < asof)
     and separation of right-censored interim marks from completed-trade metrics.
"""

from __future__ import annotations

import argparse
import json
import math
import os
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Callable, Sequence


DEFAULT_COSTS_BPS = (15.0, 30.0, 50.0)


@dataclass(frozen=True)
class ReplayTrade:
    asset_id: str
    asof_date: date
    entry_session: date
    entry_price: float
    initial_stop: float
    target_price: float
    projected_trail: float
    trailing_distance: float
    holding_sessions: int
    tick_size: float
    candidate_status: str
    strength_score: float
    stored_return: float | None
    stored_outcome: str
    fwd_bars: tuple[tuple[date, float, float, float, float], ...]  # (d, o, h, l, c)
    upper_wick_5d: float | None
    deliv_pct: float | None
    deliv_delta_10d: float | None
    nifty_5d_pct: float | None
    captured_intraday: bool = False


@dataclass(frozen=True)
class TradeSimOutcome:
    asset_id: str
    entry_date: date
    exit_date: date
    exit_reason: str  # TARGET | STOP | EXPIRED | RIGHT_CENSORED | INVALID
    gross_return: float
    net_return: float
    hold_days: int
    right_censored: bool
    final_advisory_stop: float


def _round_down(value: float, tick: float) -> float:
    return math.floor((value / tick) + 1e-12) * tick


def _round_up(value: float, tick: float) -> float:
    return math.ceil((value / tick) - 1e-12) * tick


def _is_intraday_capture(data_timestamp: datetime | None, asof_date: date, market: str) -> bool:
    """Return True if snapshot was captured before market close on asof_market_date."""
    if data_timestamp is None:
        return True  # fail-safe: assume intraday when timestamp is absent
    ts_utc = data_timestamp.astimezone(timezone.utc) if data_timestamp.tzinfo else data_timestamp.replace(tzinfo=timezone.utc)
    if ts_utc.date() > asof_date:
        return False
    if ts_utc.date() < asof_date:
        return True
    # NSE cash close = 15:30 IST = 10:00 UTC; US close = 16:00 ET (~20:00-21:00 UTC)
    close_hour_utc = 10 if market == "IN" else 21
    return ts_utc.hour < close_hour_utc


def simulate_single_trade(
    trade: ReplayTrade,
    *,
    use_adaptive_trail: bool,
    cost_bps_rt: float = 30.0,
) -> TradeSimOutcome:
    """Point-in-time bar-by-bar replay with exact labeler parity and monotonic stops.

    - Baseline (use_adaptive_trail=False) mirrors pipelines/ml/labeler.py:
      projected_trail, trailing_distance, holding_sessions, tick rounding, 0.75R BE to entry.
    - Adaptive trail (use_adaptive_trail=True) uses a NIFTY-conditioned trail distance fixed at entry
      with strictly monotonic stop updates: max(prev_stop, initial_stop, hwm - trail_dist).
    - Stop updates from bar `i` take effect strictly from bar `i + 1`.
    """
    cost = cost_bps_rt / 10_000.0
    tick = trade.tick_size if trade.tick_size > 0 else 0.05
    entry = trade.entry_price
    initial_stop = _round_down(trade.initial_stop, tick)
    projected_trail = _round_down(trade.projected_trail, tick)
    trailing_distance = _round_up(trade.trailing_distance, tick)
    target_val = _round_up(trade.target_price, tick)
    max_days = max(1, int(trade.holding_sessions))
    risk = entry - initial_stop
    if risk <= 0 or not trade.fwd_bars:
        return TradeSimOutcome(
            trade.asset_id, trade.entry_session, trade.entry_session,
            "INVALID", 0.0, -cost, 0, False, initial_stop,
        )

    target: float | None = None if use_adaptive_trail else target_val
    eff_stop = min(max(initial_stop, projected_trail), entry - tick) if not use_adaptive_trail else initial_stop
    hwm = entry
    window = trade.fwd_bars[:max_days]
    overheated = (trade.nifty_5d_pct is not None) and (trade.nifty_5d_pct > 1.0)
    trail_start_r = 0.75 if overheated else 1.0
    trail_dist_r = 0.60 if overheated else 1.10

    for idx, (d, o, h, l, c) in enumerate(window):
        day_num = idx + 1
        if idx > 0:
            if o <= eff_stop:
                exit_px = _round_down(o, tick)
                gross = exit_px / entry - 1.0
                return TradeSimOutcome(trade.asset_id, trade.entry_session, d, "STOP", gross, gross - cost, day_num, False, eff_stop)
            if target is not None and o >= target:
                exit_px = _round_down(o, tick)
                gross = exit_px / entry - 1.0
                return TradeSimOutcome(trade.asset_id, trade.entry_session, d, "TARGET", gross, gross - cost, day_num, False, eff_stop)

        # Conservative intra-bar sequencing: stop checked before target
        if l <= eff_stop:
            gross = eff_stop / entry - 1.0
            return TradeSimOutcome(trade.asset_id, trade.entry_session, d, "STOP", gross, gross - cost, day_num, False, eff_stop)
        if target is not None and h >= target:
            gross = target / entry - 1.0
            return TradeSimOutcome(trade.asset_id, trade.entry_session, d, "TARGET", gross, gross - cost, day_num, False, eff_stop)

        # Bar completed — update high-water mark & monotonic stop strictly for NEXT bar
        if h > hwm:
            hwm = h
        if use_adaptive_trail:
            if (hwm - entry) >= risk * trail_start_r:
                candidate_stop = _round_down(hwm - risk * trail_dist_r, tick)
                eff_stop = max(eff_stop, initial_stop, candidate_stop)
        else:
            next_stop = max(initial_stop, projected_trail, hwm - trailing_distance)
            if hwm >= entry + 0.75 * risk:
                next_stop = max(next_stop, entry)
            eff_stop = max(eff_stop, _round_down(next_stop, tick))

        if day_num >= max_days:
            exit_px = _round_down(c, tick)
            gross = exit_px / entry - 1.0
            return TradeSimOutcome(trade.asset_id, trade.entry_session, d, "EXPIRED", gross, gross - cost, day_num, False, eff_stop)

    # Fewer than holding_sessions bars available and neither stop nor target hit -> right-censored
    last_d, _, _, _, last_c = window[-1]
    gross = last_c / entry - 1.0
    return TradeSimOutcome(
        trade.asset_id, trade.entry_session, last_d,
        "RIGHT_CENSORED", gross, gross - cost, len(window), True, eff_stop,
    )


def passes_delivery_fade_gate(trade: ReplayTrade) -> bool:
    """Point-in-time delivery + low upper-wick fade gate."""
    if trade.deliv_delta_10d is None or trade.deliv_delta_10d < 0.0:
        return False
    if trade.upper_wick_5d is None or trade.upper_wick_5d > 0.35:
        return False
    return True


def simulate_portfolio(
    trades: Sequence[ReplayTrade],
    *,
    entry_filter: Callable[[ReplayTrade], bool],
    use_adaptive_trail: bool,
    starting_capital: float = 1_000_000.0,
    max_positions: int = 5,
    cost_bps_rt: float = 30.0,
) -> dict[str, object]:
    """Equal-capital, position-capped portfolio simulation with daily mark-to-market equity.

    Execution order on each trading date `d`:
      1. Cash/slots from positions that exited strictly BEFORE `d` (`exit_date < d`) are free.
      2. New entries on date `d` are admitted up to `max_positions` (same-day exits do NOT
         free slots or cash for same-day entries).
      3. Completed exits occurring on date `d` (`exit_date == d` and not right-censored)
         settle at EOD; open/right-censored positions are marked to market at `close(d)`.
      4. Peak equity & max drawdown are updated on EVERY trading session using MTM equity.
    Completed-trade metrics (win rate, profit factor, avg return) exclude right-censored trades.
    """
    eligible = [t for t in trades if entry_filter(t)]
    if not eligible:
        return {
            "cohort_trades": 0,
            "portfolio_trades": 0,
            "completed_trades": 0,
            "right_censored_trades": 0,
            "portfolio_return_pct": 0.0,
            "max_drawdown_pct": 0.0,
            "avg_exposure_pct": 0.0,
            "win_rate_pct": 0.0,
            "profit_factor": 0.0,
            "avg_trade_ret_pct": 0.0,
            "avg_hold_days": 0.0,
        }

    by_entry_date: dict[date, list[tuple[ReplayTrade, TradeSimOutcome, dict[date, float]]]] = defaultdict(list)
    all_dates: set[date] = set()
    for t in eligible:
        out = simulate_single_trade(t, use_adaptive_trail=use_adaptive_trail, cost_bps_rt=cost_bps_rt)
        if out.exit_reason == "INVALID":
            continue
        close_map: dict[date, float] = {}
        for d, _o, _h, _l, c in t.fwd_bars:
            if d <= out.exit_date:
                close_map[d] = c
                all_dates.add(d)
        all_dates.add(t.entry_session)
        all_dates.add(out.exit_date)
        by_entry_date[t.entry_session].append((t, out, close_map))

    for d in by_entry_date:
        by_entry_date[d].sort(key=lambda item: (-item[0].strength_score, item[0].asset_id))

    timeline = sorted(all_dates)
    cash = starting_capital
    # Active positions: dict with entry_price, alloc, exit_date, net_return, right_censored, asset_id, close_map, last_close
    active: list[dict[str, object]] = []
    taken: list[TradeSimOutcome] = []
    peak_equity = starting_capital
    max_dd = 0.0
    exposure_samples: list[float] = []

    def _mtm_value(pos: dict[str, object], d: date) -> float:
        cmap = pos["close_map"]  # type: ignore[assignment]
        px = cmap.get(d)
        if px is not None:
            pos["last_close"] = px
        last_px = float(pos["last_close"])
        return float(pos["alloc"]) * (last_px / float(pos["entry_price"]))

    for d in timeline:
        # 1. Admit new entries on date `d` BEFORE settling any same-day exits (conservative slot & cash cap)
        open_assets = {str(p["asset_id"]) for p in active}
        for t, out, cmap in by_entry_date.get(d, ()):
            if len(active) >= max_positions:
                break
            if t.asset_id in open_assets:
                continue
            current_equity = cash + sum(_mtm_value(p, d) for p in active)
            slot_size = min(cash, current_equity / max_positions)
            if slot_size <= 0:
                break
            cash -= slot_size
            active.append({
                "asset_id": t.asset_id,
                "entry_price": t.entry_price,
                "alloc": slot_size,
                "exit_date": out.exit_date,
                "net_return": out.net_return,
                "right_censored": out.right_censored,
                "close_map": cmap,
                "last_close": t.entry_price,
            })
            open_assets.add(t.asset_id)
            taken.append(out)

        # 2. Settle completed exits occurring on date `d` at EOD; keep open & right-censored MTM
        still_open: list[dict[str, object]] = []
        for pos in active:
            if (not bool(pos["right_censored"])) and pos["exit_date"] <= d:  # type: ignore[operator]
                cash += float(pos["alloc"]) * (1.0 + float(pos["net_return"]))
            else:
                still_open.append(pos)
        active = still_open

        # 3. Daily mark-to-market equity & drawdown
        invested_mtm = sum(_mtm_value(p, d) for p in active)
        equity = cash + invested_mtm
        if equity > peak_equity:
            peak_equity = equity
        if peak_equity > 0:
            dd = (peak_equity - equity) / peak_equity
            if dd > max_dd:
                max_dd = dd
            exposure_samples.append(invested_mtm / equity if equity > 0 else 0.0)

    # Final portfolio equity includes MTM value of any right-censored open positions (no forced exit)
    final_equity = cash + sum(float(p["alloc"]) * (float(p["last_close"]) / float(p["entry_price"])) for p in active)
    if peak_equity > 0:
        max_dd = max(max_dd, (peak_equity - final_equity) / peak_equity)

    completed = [o for o in taken if not o.right_censored]
    n_comp = len(completed)
    rets = [o.net_return for o in completed]
    wins = [r for r in rets if r > 0]
    losses = [r for r in rets if r <= 0]
    gross_win = sum(wins)
    gross_loss = abs(sum(losses))
    pf = round(gross_win / gross_loss, 2) if gross_loss > 0 else (99.0 if gross_win > 0 else 0.0)
    return {
        "cohort_trades": len(eligible),
        "portfolio_trades": len(taken),
        "completed_trades": n_comp,
        "right_censored_trades": len(taken) - n_comp,
        "portfolio_return_pct": round((final_equity / starting_capital - 1.0) * 100.0, 2),
        "max_drawdown_pct": round(max_dd * 100.0, 2),
        "avg_exposure_pct": round((sum(exposure_samples) / len(exposure_samples) * 100.0) if exposure_samples else 0.0, 1),
        "win_rate_pct": round((100.0 * len(wins) / n_comp) if n_comp else 0.0, 1),
        "profit_factor": pf,
        "avg_trade_ret_pct": round((100.0 * sum(rets) / n_comp) if n_comp else 0.0, 2),
        "avg_hold_days": round((sum(o.hold_days for o in completed) / n_comp) if n_comp else 0.0, 1),
    }


def run_2x2_matrix(
    trades: Sequence[ReplayTrade],
    *,
    starting_capital: float = 1_000_000.0,
    max_positions: int = 5,
) -> dict[str, dict[str, object]]:
    arms: list[tuple[str, Callable[[ReplayTrade], bool], bool]] = [
        ("GATE_OFF_TRAIL_OFF", lambda _t: True, False),
        ("GATE_OFF_TRAIL_ON", lambda _t: True, True),
        ("GATE_ON_TRAIL_OFF", passes_delivery_fade_gate, False),
        ("GATE_ON_TRAIL_ON", passes_delivery_fade_gate, True),
    ]
    out: dict[str, dict[str, object]] = {}
    for name, filt, use_trail in arms:
        base = simulate_portfolio(
            trades, entry_filter=filt, use_adaptive_trail=use_trail,
            starting_capital=starting_capital, max_positions=max_positions,
            cost_bps_rt=30.0,
        )
        cost_sens = {}
        for bps in DEFAULT_COSTS_BPS:
            c_res = simulate_portfolio(
                trades, entry_filter=filt, use_adaptive_trail=use_trail,
                starting_capital=starting_capital, max_positions=max_positions,
                cost_bps_rt=bps,
            )
            cost_sens[f"{int(bps)}bps_return_pct"] = c_res["portfolio_return_pct"]
        out[name] = {**base, "cost_sensitivity": cost_sens}
    return out


def split_purged_oos(
    trades: Sequence[ReplayTrade],
    *,
    train_fraction: float = 0.60,
) -> tuple[list[ReplayTrade], list[ReplayTrade], dict[str, object]]:
    """Chronological split purged strictly by actual outcome exit dates (zero overlap)."""
    dates = sorted({t.asof_date for t in trades})
    if len(dates) < 5:
        return list(trades), [], {
            "total_dates": len(dates),
            "train_dates": len(dates),
            "max_train_exit_date": None,
            "oos_dates": 0,
            "oos_start": None,
            "oos_end": None,
        }
    split_idx = max(1, int(len(dates) * train_fraction))
    train_end = dates[split_idx - 1]
    train_set = [t for t in trades if t.asof_date <= train_end]
    # Purge strictly by the latest actual outcome date of every training trade
    train_exits = [
        simulate_single_trade(t, use_adaptive_trail=False).exit_date
        for t in train_set
    ]
    max_train_exit = max(train_exits) if train_exits else train_end
    oos_set = [t for t in trades if t.asof_date > max_train_exit]
    oos_dates = sorted({t.asof_date for t in oos_set})
    return train_set, oos_set, {
        "total_dates": len(dates),
        "train_dates": split_idx,
        "max_train_exit_date": max_train_exit.isoformat(),
        "oos_dates": len(oos_dates),
        "oos_start": oos_dates[0].isoformat() if oos_dates else None,
        "oos_end": oos_dates[-1].isoformat() if oos_dates else None,
    }


def evaluate_promotion_gates(
    train_matrix: dict[str, dict[str, object]],
    oos_matrix: dict[str, dict[str, object]],
    oos_dates: int,
    parity_drift_pct: float | None,
) -> dict[str, object]:
    """Select & freeze the candidate arm on earlier training data, then grade it once on OOS."""
    candidates = ("GATE_ON_TRAIL_OFF", "GATE_ON_TRAIL_ON", "GATE_OFF_TRAIL_ON")
    selected_arm = max(
        candidates,
        key=lambda k: float(train_matrix.get(k, {}).get("portfolio_return_pct", -999.0)),
    )
    baseline = oos_matrix.get("GATE_OFF_TRAIL_OFF", {})
    cand = oos_matrix.get(selected_arm, {})

    base_ret = float(baseline.get("portfolio_return_pct", 0.0))
    base_pf = float(baseline.get("profit_factor", 0.0))
    base_dd = float(baseline.get("max_drawdown_pct", 0.0))

    cand_ret = float(cand.get("portfolio_return_pct", 0.0))
    cand_pf = float(cand.get("profit_factor", 0.0))
    cand_dd = float(cand.get("max_drawdown_pct", 0.0))
    cand_completed = int(cand.get("completed_trades", 0))
    cand_50bps = float((cand.get("cost_sensitivity") or {}).get("50bps_return_pct", -999.0))
    parity_ok = (parity_drift_pct is not None) and (parity_drift_pct <= 0.25)

    gates = [
        {
            "id": "baseline_parity",
            "label": "Baseline replay parity drift <= 0.25% vs ml_labels",
            "passed": parity_ok,
            "current": f"{parity_drift_pct:.3f}%" if parity_drift_pct is not None else "n/a",
            "required": "<= 0.250%",
        },
        {
            "id": "oos_dates",
            "label": "Untouched OOS trading dates >= 40 (post-exit purge)",
            "passed": oos_dates >= 40,
            "current": oos_dates,
            "required": 40,
        },
        {
            "id": "oos_trades",
            "label": "OOS completed portfolio trades >= 40",
            "passed": cand_completed >= 40,
            "current": cand_completed,
            "required": 40,
        },
        {
            "id": "oos_return",
            "label": "OOS net return > 0% and beats baseline by >= +1.5%",
            "passed": cand_completed > 0 and cand_ret > 0.0 and (cand_ret - base_ret) >= 1.5,
            "current": f"{cand_ret:+.2f}% (vs {base_ret:+.2f}%)",
            "required": "> 0% and >= +1.5% over baseline",
        },
        {
            "id": "oos_pf",
            "label": "OOS completed profit factor >= 1.25 and beats baseline",
            "passed": cand_completed > 0 and cand_pf >= 1.25 and cand_pf > base_pf,
            "current": f"{cand_pf:.2f} (vs {base_pf:.2f})",
            "required": ">= 1.25 and > baseline",
        },
        {
            "id": "oos_drawdown",
            "label": "OOS MTM max drawdown <= 10% and <= baseline",
            "passed": cand_completed > 0 and cand_dd <= 10.0 and cand_dd <= base_dd,
            "current": f"{cand_dd:.2f}% (vs {base_dd:.2f}%)",
            "required": "<= 10% and <= baseline",
        },
        {
            "id": "cost_stress_50bps",
            "label": "Positive OOS return at 50 bps round-trip cost",
            "passed": cand_completed > 0 and cand_50bps > 0.0,
            "current": f"{cand_50bps:+.2f}%",
            "required": "> 0%",
        },
    ]
    all_passed = all(g["passed"] for g in gates)
    return {
        "verdict": "READY_TO_PROMOTE" if all_passed else "KEEP_IN_SHADOW",
        "best_candidate_arm": selected_arm,
        "selected_on": "train_window_frozen",
        "gates_passed": sum(1 for g in gates if g["passed"]),
        "gates_total": len(gates),
        "gates": gates,
    }


def load_replay_data(
    database_url: str,
    market: str,
    since_date: str,
) -> tuple[list[ReplayTrade], dict[str, object]]:
    import psycopg2

    tick_size = 0.05 if market == "IN" else 0.01
    with psycopg2.connect(database_url) as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                select l.outcome, f.candidate_status, count(*)::int
                  from public.ml_labels l
                  join public.ml_feature_snapshots f on f.id = l.feature_snapshot_id
                 where l.market = %s and l.asof_market_date >= %s::date
                 group by l.outcome, f.candidate_status
                """,
                (market, since_date),
            )
            reconciliation_rows = cur.fetchall()

            cur.execute(
                """
                select l.asset_id::text, l.asof_market_date, l.entry_session,
                       l.entry_price::float, l.initial_stop_used::float, l.target_used::float,
                       coalesce(s.projected_trail::float, l.initial_stop_used::float),
                       l.trailing_distance_used::float,
                       coalesce(s.expected_days::int, 15),
                       f.candidate_status, s.strength_score::float,
                       l.realized_return::float, l.outcome, f.data_timestamp
                  from public.ml_labels l
                  join public.ml_feature_snapshots f on f.id = l.feature_snapshot_id
                  join public.strong_swing_snapshots s on s.snapshot_id = f.candidate_snapshot_id
                 where l.market = %s
                   and l.entry_session is not null
                   and l.entry_price is not null
                   and l.asof_market_date >= %s::date
                 order by l.asof_market_date asc, l.asset_id asc
                """,
                (market, since_date),
            )
            raw_trades = cur.fetchall()
            if not raw_trades:
                return [], {"total_labeled_rows": 0, "entered_trades": 0}

            asset_ids = list({r[0] for r in raw_trades})
            min_date = min(r[1] for r in raw_trades)
            max_date = max(r[2] for r in raw_trades) + timedelta(days=45)

            cur.execute(
                """
                select asset_id::text, date, open::float, high::float, low::float, close::float
                  from public.daily_ohlcv
                 where asset_id = any(%s::uuid[])
                   and date >= %s::date - interval '25 days'
                   and date <= %s::date
                 order by asset_id, date asc
                """,
                (asset_ids, min_date, max_date),
            )
            bars_by_asset: dict[str, list[tuple[date, float, float, float, float]]] = defaultdict(list)
            for aid, d, o, h, l, c in cur.fetchall():
                if None not in (o, h, l, c):
                    bars_by_asset[aid].append((d, o, h, l, c))

            deliv_by_asset: dict[str, list[tuple[date, float]]] = defaultdict(list)
            if market == "IN":
                cur.execute(
                    """
                    select asset_id::text, date, deliv_pct::float
                      from public.daily_delivery_metrics
                     where asset_id = any(%s::uuid[])
                       and date >= %s::date - interval '35 days'
                       and date <= %s::date
                     order by asset_id, date asc
                    """,
                    (asset_ids, min_date, max_date),
                )
                for aid, d, dp in cur.fetchall():
                    if dp is not None:
                        deliv_by_asset[aid].append((d, dp))

            bench_tickers = ("NIFTY", "NIFTYBEES") if market == "IN" else ("SPY",)
            cur.execute(
                """
                select o.date, o.close::float
                  from public.daily_ohlcv o
                  join public.assets a on a.id = o.asset_id
                 where a.ticker = any(%s::text[])
                   and o.date >= %s::date - interval '90 days'
                 order by a.ticker asc, o.date asc
                """,
                (list(bench_tickers), min_date),
            )
            bench_by_date: dict[date, float] = {}
            for d, c in cur.fetchall():
                if d not in bench_by_date and c is not None:
                    bench_by_date[d] = c
            bench_dates = sorted(bench_by_date.keys())

    trades: list[ReplayTrade] = []
    parity_diffs: list[float] = []
    intraday_count = 0
    for (
        aid, asof, entry_dt, entry, stop, target, proj_trail, trail_dist,
        expected_days, status, score, stored_ret, stored_outcome, data_ts,
    ) in raw_trades:
        all_bars = bars_by_asset.get(aid, [])
        fwd = tuple(b for b in all_bars if b[0] >= entry_dt)
        if not fwd or entry <= stop:
            continue

        # Capture-time availability: intraday captures cannot use same-day EOD OHLCV/delivery
        intraday_cap = _is_intraday_capture(data_ts, asof, market)
        if intraday_cap:
            intraday_count += 1
        pit_bars = [b for b in all_bars if (b[0] < asof if intraday_cap else b[0] <= asof)]
        wicks = [max(0.0, (h - max(o, c)) / (h - l)) for _, o, h, l, c in pit_bars[-5:] if h > l]
        uw5 = round(sum(wicks) / len(wicks), 4) if wicks else None

        pit_deliv = [dp for d, dp in deliv_by_asset.get(aid, []) if (d < asof if intraday_cap else d <= asof)]
        deliv_now = pit_deliv[-1] if pit_deliv else None
        deliv_delta = round(pit_deliv[-1] - sum(pit_deliv[-11:-1]) / len(pit_deliv[-11:-1]), 2) if len(pit_deliv) >= 6 else None

        pit_bench = [bench_by_date[d] for d in bench_dates if (d < asof if intraday_cap else d <= asof)]
        nifty_5d = round((pit_bench[-1] / pit_bench[-6] - 1.0) * 100.0, 2) if len(pit_bench) >= 6 else None

        rt = ReplayTrade(
            asset_id=aid, asof_date=asof, entry_session=entry_dt,
            entry_price=entry, initial_stop=stop, target_price=target,
            projected_trail=proj_trail, trailing_distance=trail_dist,
            holding_sessions=int(expected_days), tick_size=tick_size,
            candidate_status=str(status), strength_score=score,
            stored_return=stored_ret, stored_outcome=str(stored_outcome),
            fwd_bars=fwd, upper_wick_5d=uw5, deliv_pct=deliv_now,
            deliv_delta_10d=deliv_delta, nifty_5d_pct=nifty_5d,
            captured_intraday=intraday_cap,
        )
        trades.append(rt)
        if stored_ret is not None:
            sim = simulate_single_trade(rt, use_adaptive_trail=False, cost_bps_rt=30.0)
            parity_diffs.append(abs(sim.net_return - stored_ret))

    by_status: dict[str, int] = defaultdict(int)
    by_outcome: dict[str, int] = defaultdict(int)
    for outcome, status, cnt in reconciliation_rows:
        by_outcome[str(outcome)] += int(cnt)
        if str(outcome) != "NOT_ENTERED":
            by_status[str(status)] += int(cnt)

    mean_parity_pct = round((sum(parity_diffs) / len(parity_diffs) * 100.0), 3) if parity_diffs else None
    reconciliation = {
        "total_labeled_rows": sum(by_outcome.values()),
        "entered_trades": len(trades),
        "strict_entries": sum(1 for t in trades if t.candidate_status in ("EXECUTION_READY", "WAIT_FOR_ENTRY")),
        "intraday_captured_trades": intraday_count,
        "by_outcome": dict(by_outcome),
        "by_entered_status": dict(by_status),
        "right_censored_entered": sum(1 for t in trades if simulate_single_trade(t, use_adaptive_trail=False).right_censored),
        "mean_abs_parity_drift_pct": mean_parity_pct,
        "pit_mode": "capture_timestamp_enforced",
    }
    return trades, reconciliation


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL"), required=False)
    parser.add_argument("--market", choices=("IN", "US"), default="IN")
    parser.add_argument("--since", default="2026-11-01")
    parser.add_argument("--starting-capital", type=float, default=1_000_000.0)
    parser.add_argument("--max-positions", type=int, default=5)
    args = parser.parse_args()
    if not args.database_url:
        parser.error("--database-url or DATABASE_URL is required")
    return args


def main() -> None:
    args = parse_args()
    trades, reconciliation = load_replay_data(args.database_url, args.market, args.since)
    if not trades:
        print(json.dumps({"market": args.market, "reconciliation": reconciliation, "promotion": {"verdict": "KEEP_IN_SHADOW"}}))
        return

    full_matrix = run_2x2_matrix(
        trades, starting_capital=args.starting_capital, max_positions=args.max_positions,
    )
    strict_trades = [t for t in trades if t.candidate_status in ("EXECUTION_READY", "WAIT_FOR_ENTRY")]
    strict_matrix = run_2x2_matrix(
        strict_trades, starting_capital=args.starting_capital, max_positions=args.max_positions,
    )
    train_trades, oos_trades, oos_meta = split_purged_oos(trades)
    train_matrix = run_2x2_matrix(
        train_trades, starting_capital=args.starting_capital, max_positions=args.max_positions,
    )
    oos_matrix = run_2x2_matrix(
        oos_trades, starting_capital=args.starting_capital, max_positions=args.max_positions,
    )
    promotion = evaluate_promotion_gates(
        train_matrix,
        oos_matrix,
        int(oos_meta["oos_dates"]),
        reconciliation.get("mean_abs_parity_drift_pct"),  # type: ignore[arg-type]
    )

    report = {
        "market": args.market,
        "since": args.since,
        "portfolio_config": {
            "starting_capital": args.starting_capital,
            "max_positions": args.max_positions,
            "base_cost_bps_rt": 30,
        },
        "reconciliation": reconciliation,
        "full_sample_2x2": full_matrix,
        "strict_cohort_2x2": strict_matrix,
        "train_2x2": train_matrix,
        "oos_split": oos_meta,
        "oos_2x2": oos_matrix,
        "promotion": promotion,
    }
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()

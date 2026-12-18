#!/usr/bin/env python3
"""Reproducible shadow strategy replay, 2x2 ablation, and promotion readiness engine.

Read-only against Postgres. Never modifies live scanner gates or Trade Ledger exits.
Evaluates:
  - Baseline reconciliation (strict vs broader cohorts, right-censored trades)
  - 2x2 matrix: (Delivery+Fade Entry Gate OFF/ON) x (Monotonic Adaptive Trail OFF/ON)
  - Equal-capital, position-capped portfolio simulation (return, drawdown, exposure, turnover)
  - Cost sensitivity (15 / 30 / 50 bps round-trip)
  - Purged chronological out-of-sample split + objective promotion gates
"""

from __future__ import annotations

import argparse
import json
import os
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, timedelta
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
    candidate_status: str
    strength_score: float
    stored_return: float | None
    stored_outcome: str
    fwd_bars: tuple[tuple[date, float, float, float, float], ...]  # (d, o, h, l, c)
    upper_wick_5d: float | None
    deliv_pct: float | None
    deliv_delta_10d: float | None
    nifty_5d_pct: float | None


@dataclass(frozen=True)
class TradeSimOutcome:
    asset_id: str
    entry_date: date
    exit_date: date
    exit_reason: str  # TARGET | STOP | EXPIRED | RIGHT_CENSORED
    gross_return: float
    net_return: float
    hold_days: int
    right_censored: bool
    final_advisory_stop: float


def simulate_single_trade(
    trade: ReplayTrade,
    *,
    use_adaptive_trail: bool,
    cost_bps_rt: float = 30.0,
    max_days: int = 15,
) -> TradeSimOutcome:
    """Point-in-time bar-by-bar replay with strictly monotonic stop updates.

    - Gap-through open fills on day > 1.
    - Conservative stop-before-target on ambiguous same-bar touches.
    - Stop updates derived from bar `i` take effect strictly from bar `i + 1`.
    - Monotonic invariant: effective_stop = max(prev_stop, initial_stop, hwm - trail_dist).
    """
    cost = cost_bps_rt / 10_000.0
    entry = trade.entry_price
    initial_stop = trade.initial_stop
    risk = entry - initial_stop
    if risk <= 0 or not trade.fwd_bars:
        return TradeSimOutcome(
            trade.asset_id, trade.entry_session, trade.entry_session,
            "INVALID", 0.0, -cost, 0, False, initial_stop,
        )

    target: float | None = None if use_adaptive_trail else trade.target_price
    eff_stop = initial_stop
    hwm = entry
    window = trade.fwd_bars[:max_days]
    overheated = (trade.nifty_5d_pct is not None) and (trade.nifty_5d_pct > 1.0)
    trail_start_r = 0.75 if overheated else 1.0
    trail_dist_r = 0.60 if overheated else 1.10

    for idx, (d, o, h, l, c) in enumerate(window):
        day_num = idx + 1
        # Gap-through checks on sessions after entry_session
        if idx > 0:
            if o <= eff_stop:
                gross = o / entry - 1.0
                return TradeSimOutcome(trade.asset_id, trade.entry_session, d, "STOP", gross, gross - cost, day_num, False, eff_stop)
            if target is not None and o >= target:
                gross = o / entry - 1.0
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
                candidate_stop = hwm - risk * trail_dist_r
                eff_stop = max(eff_stop, initial_stop, candidate_stop)
        else:
            # Original baseline breakeven ratchet at +0.75R
            if (hwm - entry) >= risk * 0.75:
                eff_stop = max(eff_stop, initial_stop, entry * (1.0 + cost))

    last_d, _, _, _, last_c = window[-1]
    gross = last_c / entry - 1.0
    right_censored = len(window) < max_days
    reason = "RIGHT_CENSORED" if right_censored else "EXPIRED"
    return TradeSimOutcome(
        trade.asset_id, trade.entry_session, last_d,
        reason, gross, gross - cost, len(window), right_censored, eff_stop,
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
    max_days: int = 15,
) -> dict[str, object]:
    """Equal-capital, position-capped portfolio simulation across chronological dates."""
    eligible = [t for t in trades if entry_filter(t)]
    if not eligible:
        return {
            "cohort_trades": 0,
            "portfolio_trades": 0,
            "portfolio_return_pct": 0.0,
            "max_drawdown_pct": 0.0,
            "avg_exposure_pct": 0.0,
            "win_rate_pct": 0.0,
            "profit_factor": 0.0,
            "avg_trade_ret_pct": 0.0,
            "avg_hold_days": 0.0,
            "right_censored_trades": 0,
        }

    # Pre-simulate each eligible trade so entry/exit dates and net returns are exact
    by_entry_date: dict[date, list[tuple[ReplayTrade, TradeSimOutcome]]] = defaultdict(list)
    all_dates: set[date] = set()
    for t in eligible:
        out = simulate_single_trade(t, use_adaptive_trail=use_adaptive_trail, cost_bps_rt=cost_bps_rt, max_days=max_days)
        by_entry_date[t.entry_session].append((t, out))
        all_dates.add(t.entry_session)
        all_dates.add(out.exit_date)

    # Sort same-day candidates deterministically by strength_score desc, then asset_id
    for d in by_entry_date:
        by_entry_date[d].sort(key=lambda pair: (-pair[0].strength_score, pair[0].asset_id))

    timeline = sorted(all_dates)
    cash = starting_capital
    # Active positions: list of (exit_date, allocated_capital, net_return, asset_id)
    active: list[tuple[date, float, float, str]] = []
    taken: list[TradeSimOutcome] = []
    peak_equity = starting_capital
    max_dd = 0.0
    exposure_samples: list[float] = []

    for d in timeline:
        # 1. Close positions exiting on or before date d
        still_open: list[tuple[date, float, float, str]] = []
        for exit_d, alloc, net_ret, aid in active:
            if exit_d <= d:
                cash += alloc * (1.0 + net_ret)
            else:
                still_open.append((exit_d, alloc, net_ret, aid))
        active = still_open

        # 2. Enter new positions up to max_positions (avoid duplicate open asset)
        open_assets = {aid for _, _, _, aid in active}
        for t, out in by_entry_date.get(d, ()):
            if len(active) >= max_positions:
                break
            if t.asset_id in open_assets:
                continue
            current_equity = cash + sum(alloc for _, alloc, _, _ in active)
            slot_size = min(cash, current_equity / max_positions)
            if slot_size <= 0:
                break
            cash -= slot_size
            active.append((out.exit_date, slot_size, out.net_return, t.asset_id))
            open_assets.add(t.asset_id)
            taken.append(out)

        # 3. Record end-of-day equity & exposure
        invested = sum(alloc for _, alloc, _, _ in active)
        equity = cash + invested
        if equity > peak_equity:
            peak_equity = equity
        if peak_equity > 0:
            dd = (peak_equity - equity) / peak_equity
            if dd > max_dd:
                max_dd = dd
            exposure_samples.append(invested / equity)

    # Settle any remaining positions at their simulated exit
    for _, alloc, net_ret, _ in active:
        cash += alloc * (1.0 + net_ret)
    final_equity = cash
    if peak_equity > 0:
        max_dd = max(max_dd, (peak_equity - final_equity) / peak_equity)

    n = len(taken)
    rets = [o.net_return for o in taken]
    wins = [r for r in rets if r > 0]
    losses = [r for r in rets if r <= 0]
    gross_win = sum(wins)
    gross_loss = abs(sum(losses))
    pf = round(gross_win / gross_loss, 2) if gross_loss > 0 else (99.0 if gross_win > 0 else 0.0)
    return {
        "cohort_trades": len(eligible),
        "portfolio_trades": n,
        "portfolio_return_pct": round((final_equity / starting_capital - 1.0) * 100.0, 2),
        "max_drawdown_pct": round(max_dd * 100.0, 2),
        "avg_exposure_pct": round((sum(exposure_samples) / len(exposure_samples) * 100.0) if exposure_samples else 0.0, 1),
        "win_rate_pct": round((100.0 * len(wins) / n) if n else 0.0, 1),
        "profit_factor": pf,
        "avg_trade_ret_pct": round((100.0 * sum(rets) / n) if n else 0.0, 2),
        "avg_hold_days": round((sum(o.hold_days for o in taken) / n) if n else 0.0, 1),
        "right_censored_trades": sum(1 for o in taken if o.right_censored),
    }


def run_2x2_matrix(
    trades: Sequence[ReplayTrade],
    *,
    starting_capital: float = 1_000_000.0,
    max_positions: int = 5,
    max_days: int = 15,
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
            cost_bps_rt=30.0, max_days=max_days,
        )
        cost_sens = {}
        for bps in DEFAULT_COSTS_BPS:
            c_res = simulate_portfolio(
                trades, entry_filter=filt, use_adaptive_trail=use_trail,
                starting_capital=starting_capital, max_positions=max_positions,
                cost_bps_rt=bps, max_days=max_days,
            )
            cost_sens[f"{int(bps)}bps_return_pct"] = c_res["portfolio_return_pct"]
        out[name] = {**base, "cost_sensitivity": cost_sens}
    return out


def split_purged_oos(
    trades: Sequence[ReplayTrade],
    *,
    train_fraction: float = 0.60,
    purge_sessions: int = 15,
) -> tuple[list[ReplayTrade], list[ReplayTrade], dict[str, object]]:
    dates = sorted({t.asof_date for t in trades})
    if len(dates) <= purge_sessions + 4:
        return list(trades), [], {
            "total_dates": len(dates),
            "train_dates": len(dates),
            "purge_sessions": purge_sessions,
            "oos_dates": 0,
            "oos_start": None,
            "oos_end": None,
        }
    split_idx = max(1, int(len(dates) * train_fraction))
    train_end = dates[split_idx - 1]
    oos_start_idx = split_idx + purge_sessions
    if oos_start_idx >= len(dates):
        return [t for t in trades if t.asof_date <= train_end], [], {
            "total_dates": len(dates),
            "train_dates": split_idx,
            "purge_sessions": purge_sessions,
            "oos_dates": 0,
            "oos_start": None,
            "oos_end": None,
        }
    oos_start = dates[oos_start_idx]
    train_set = [t for t in trades if t.asof_date <= train_end]
    oos_set = [t for t in trades if t.asof_date >= oos_start]
    return train_set, oos_set, {
        "total_dates": len(dates),
        "train_dates": split_idx,
        "purge_sessions": purge_sessions,
        "oos_dates": len(dates) - oos_start_idx,
        "oos_start": oos_start.isoformat(),
        "oos_end": dates[-1].isoformat(),
    }


def evaluate_promotion_gates(
    oos_matrix: dict[str, dict[str, object]],
    oos_dates: int,
) -> dict[str, object]:
    """Objective promotion gates determining when to switch from shadow to live."""
    baseline = oos_matrix.get("GATE_OFF_TRAIL_OFF", {})
    candidates = ("GATE_ON_TRAIL_OFF", "GATE_ON_TRAIL_ON", "GATE_OFF_TRAIL_ON")
    best_arm = max(
        candidates,
        key=lambda k: float(oos_matrix.get(k, {}).get("portfolio_return_pct", -999.0)),
    )
    cand = oos_matrix.get(best_arm, {})

    base_ret = float(baseline.get("portfolio_return_pct", 0.0))
    base_pf = float(baseline.get("profit_factor", 0.0))
    base_dd = float(baseline.get("max_drawdown_pct", 0.0))

    cand_ret = float(cand.get("portfolio_return_pct", 0.0))
    cand_pf = float(cand.get("profit_factor", 0.0))
    cand_dd = float(cand.get("max_drawdown_pct", 0.0))
    cand_trades = int(cand.get("portfolio_trades", 0))
    cand_50bps = float((cand.get("cost_sensitivity") or {}).get("50bps_return_pct", -999.0))

    gates = [
        {
            "id": "oos_dates",
            "label": "Untouched OOS trading dates >= 40",
            "passed": oos_dates >= 40,
            "current": oos_dates,
            "required": 40,
        },
        {
            "id": "oos_trades",
            "label": "OOS portfolio trades >= 40",
            "passed": cand_trades >= 40,
            "current": cand_trades,
            "required": 40,
        },
        {
            "id": "oos_return",
            "label": "OOS net return > 0% and beats baseline by >= +1.5%",
            "passed": cand_ret > 0.0 and (cand_ret - base_ret) >= 1.5,
            "current": f"{cand_ret:+.2f}% (vs {base_ret:+.2f}%)",
            "required": "> 0% and >= +1.5% over baseline",
        },
        {
            "id": "oos_pf",
            "label": "OOS profit factor >= 1.25 and beats baseline",
            "passed": cand_pf >= 1.25 and cand_pf > base_pf,
            "current": f"{cand_pf:.2f} (vs {base_pf:.2f})",
            "required": ">= 1.25 and > baseline",
        },
        {
            "id": "oos_drawdown",
            "label": "OOS max drawdown <= 10% and <= baseline",
            "passed": cand_trades > 0 and cand_dd <= 10.0 and cand_dd <= base_dd,
            "current": f"{cand_dd:.2f}% (vs {base_dd:.2f}%)",
            "required": "<= 10% and <= baseline",
        },
        {
            "id": "cost_stress_50bps",
            "label": "Positive OOS return at 50 bps round-trip cost",
            "passed": cand_trades > 0 and cand_50bps > 0.0,
            "current": f"{cand_50bps:+.2f}%",
            "required": "> 0%",
        },
    ]
    all_passed = all(g["passed"] for g in gates)
    return {
        "verdict": "READY_TO_PROMOTE" if all_passed else "KEEP_IN_SHADOW",
        "best_candidate_arm": best_arm,
        "gates_passed": sum(1 for g in gates if g["passed"]),
        "gates_total": len(gates),
        "gates": gates,
    }


def load_replay_data(
    database_url: str,
    market: str,
    since_date: str,
    intraday_pit: bool = False,
) -> tuple[list[ReplayTrade], dict[str, object]]:
    import psycopg2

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
                       f.candidate_status, s.strength_score::float,
                       l.realized_return::float, l.outcome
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
                return [], {"total_labeled": 0, "entered_trades": 0}

            asset_ids = list({r[0] for r in raw_trades})
            min_date = min(r[1] for r in raw_trades)
            max_date = max(r[2] for r in raw_trades) + timedelta(days=35)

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
    for aid, asof, entry_dt, entry, stop, target, status, score, stored_ret, stored_outcome in raw_trades:
        all_bars = bars_by_asset.get(aid, [])
        fwd = tuple(b for b in all_bars if b[0] >= entry_dt)
        if not fwd or entry <= stop:
            continue
        # Point-in-time cutoff: intraday signals cannot see same-day completed close/delivery
        pit_bars = [b for b in all_bars if (b[0] < asof if intraday_pit else b[0] <= asof)]
        wicks = [max(0.0, (h - max(o, c)) / (h - l)) for _, o, h, l, c in pit_bars[-5:] if h > l]
        uw5 = round(sum(wicks) / len(wicks), 4) if wicks else None

        pit_deliv = [dp for d, dp in deliv_by_asset.get(aid, []) if (d < asof if intraday_pit else d <= asof)]
        deliv_now = pit_deliv[-1] if pit_deliv else None
        deliv_delta = round(pit_deliv[-1] - sum(pit_deliv[-11:-1]) / len(pit_deliv[-11:-1]), 2) if len(pit_deliv) >= 6 else None

        pit_bench = [bench_by_date[d] for d in bench_dates if (d < asof if intraday_pit else d <= asof)]
        nifty_5d = round((pit_bench[-1] / pit_bench[-6] - 1.0) * 100.0, 2) if len(pit_bench) >= 6 else None

        rt = ReplayTrade(
            asset_id=aid, asof_date=asof, entry_session=entry_dt,
            entry_price=entry, initial_stop=stop, target_price=target,
            candidate_status=str(status), strength_score=score,
            stored_return=stored_ret, stored_outcome=str(stored_outcome),
            fwd_bars=fwd, upper_wick_5d=uw5, deliv_pct=deliv_now,
            deliv_delta_10d=deliv_delta, nifty_5d_pct=nifty_5d,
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

    reconciliation = {
        "total_labeled_rows": sum(by_outcome.values()),
        "entered_trades": len(trades),
        "strict_entries": sum(1 for t in trades if t.candidate_status in ("EXECUTION_READY", "WAIT_FOR_ENTRY")),
        "by_outcome": dict(by_outcome),
        "by_entered_status": dict(by_status),
        "right_censored_entered": sum(1 for t in trades if simulate_single_trade(t, use_adaptive_trail=False).right_censored),
        "mean_abs_parity_drift_pct": round((sum(parity_diffs) / len(parity_diffs) * 100.0), 3) if parity_diffs else None,
        "pit_mode": "intraday_prev_bar" if intraday_pit else "eod_next_session_entry",
    }
    return trades, reconciliation


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database-url", default=os.environ.get("DATABASE_URL"), required=False)
    parser.add_argument("--market", choices=("IN", "US"), default="IN")
    parser.add_argument("--since", default="2026-11-01")
    parser.add_argument("--starting-capital", type=float, default=1_000_000.0)
    parser.add_argument("--max-positions", type=int, default=5)
    parser.add_argument("--purge-sessions", type=int, default=15)
    parser.add_argument("--intraday-pit", action="store_true")
    args = parser.parse_args()
    if not args.database_url:
        parser.error("--database-url or DATABASE_URL is required")
    return args


def main() -> None:
    args = parse_args()
    trades, reconciliation = load_replay_data(
        args.database_url, args.market, args.since, intraday_pit=args.intraday_pit,
    )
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
    _, oos_trades, oos_meta = split_purged_oos(trades, purge_sessions=args.purge_sessions)
    oos_matrix = run_2x2_matrix(
        oos_trades, starting_capital=args.starting_capital, max_positions=args.max_positions,
    )
    promotion = evaluate_promotion_gates(oos_matrix, int(oos_meta["oos_dates"]))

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
        "oos_split": oos_meta,
        "oos_2x2": oos_matrix,
        "promotion": promotion,
    }
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()

import os
import sys
import unittest
from datetime import date, datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from shadow_replay import (
    ReplayTrade,
    _is_intraday_capture,
    evaluate_promotion_gates,
    passes_delivery_fade_gate,
    run_2x2_matrix,
    simulate_portfolio,
    simulate_single_trade,
    split_purged_oos,
)


def _make_trade(
    idx: int,
    d: date,
    fwd: list[tuple[date, float, float, float, float]],
    *,
    deliv_delta: float = 4.0,
    uw5: float = 0.20,
    nifty_5d: float = 0.4,
    score: float = 70.0,
    holding_sessions: int = 15,
) -> ReplayTrade:
    return ReplayTrade(
        asset_id=f"asset-{idx}",
        asof_date=d,
        entry_session=d + timedelta(days=1),
        entry_price=100.0,
        initial_stop=95.0,
        target_price=110.0,
        projected_trail=95.0,
        trailing_distance=5.0,
        holding_sessions=holding_sessions,
        tick_size=0.05,
        candidate_status="EXECUTION_READY",
        strength_score=score,
        stored_return=None,
        stored_outcome="TARGET_FIRST",
        fwd_bars=tuple(fwd),
        upper_wick_5d=uw5,
        deliv_pct=52.0,
        deliv_delta_10d=deliv_delta,
        nifty_5d_pct=nifty_5d,
    )


class ShadowReplayTests(unittest.TestCase):
    def test_open_position_mtm_drawdown_captured_even_when_trade_hits_target(self):
        # Reviewer reproduction: trade drops -4.9% at close on Day 1, then recovers and hits target on Day 2
        d0 = date(2026, 11, 1)
        fwd = [
            (d0 + timedelta(days=1), 100.0, 100.5, 95.1, 95.1),  # -4.9% MTM close, above 95.0 stop
            (d0 + timedelta(days=2), 96.0, 110.5, 96.0, 110.0),  # hits target 110
        ]
        t = _make_trade(1, d0, fwd)
        res = simulate_portfolio([t], entry_filter=lambda _: True, use_adaptive_trail=False, max_positions=1)
        self.assertGreater(res["max_drawdown_pct"], 4.5)
        self.assertGreater(res["portfolio_return_pct"], 9.0)

    def test_same_day_exit_does_not_fund_same_day_entry(self):
        d0 = date(2026, 11, 1)
        # Trade 1 enters Day 1, exits Day 2
        t1 = _make_trade(1, d0, [
            (d0 + timedelta(days=1), 100.0, 101.0, 99.0, 100.5),
            (d0 + timedelta(days=2), 101.0, 111.0, 100.0, 110.5),
        ])
        # Trade 2 tries to enter on Day 2 with max_positions=1 -> must be blocked because t1 is still open on Day 2
        t2 = _make_trade(2, d0 + timedelta(days=1), [
            (d0 + timedelta(days=2), 100.0, 111.0, 99.0, 110.5),
        ])
        res = simulate_portfolio([t1, t2], entry_filter=lambda _: True, use_adaptive_trail=False, max_positions=1)
        self.assertEqual(res["portfolio_trades"], 1)

    def test_monotonic_stop_never_lowers_and_applies_next_bar_only(self):
        d0 = date(2026, 11, 1)
        fwd = [
            (d0 + timedelta(days=1), 100.0, 112.0, 99.0, 111.0),
            (d0 + timedelta(days=2), 110.0, 111.0, 106.0, 108.0),
        ]
        t = _make_trade(1, d0, fwd, nifty_5d=0.2)
        out = simulate_single_trade(t, use_adaptive_trail=True, cost_bps_rt=30.0)
        self.assertEqual(out.exit_reason, "STOP")
        self.assertEqual(out.hold_days, 2)
        self.assertAlmostEqual(out.final_advisory_stop, 106.5, places=4)
        self.assertAlmostEqual(out.gross_return, 0.065, places=4)

    def test_right_censored_excluded_from_completed_trade_metrics(self):
        d0 = date(2026, 12, 15)
        fwd = [
            (d0 + timedelta(days=1), 100.0, 102.0, 98.0, 101.0),
            (d0 + timedelta(days=2), 101.0, 103.0, 99.0, 102.0),
        ]
        t = _make_trade(3, d0, fwd, holding_sessions=15)
        res = simulate_portfolio([t], entry_filter=lambda _: True, use_adaptive_trail=False, max_positions=1)
        self.assertEqual(res["portfolio_trades"], 1)
        self.assertEqual(res["completed_trades"], 0)
        self.assertEqual(res["right_censored_trades"], 1)
        self.assertEqual(res["win_rate_pct"], 0.0)
        self.assertEqual(res["profit_factor"], 0.0)

    def test_capture_timestamp_pit_detection(self):
        d = date(2026, 12, 14)
        # 12:00 IST = 06:30 UTC -> intraday for IN
        self.assertTrue(_is_intraday_capture(datetime(2026, 12, 14, 6, 30, tzinfo=timezone.utc), d, "IN"))
        # 16:00 IST = 10:30 UTC -> after close for IN
        self.assertFalse(_is_intraday_capture(datetime(2026, 12, 14, 10, 30, tzinfo=timezone.utc), d, "IN"))

    def test_train_selection_outcome_purge_and_parity_gate(self):
        base = date(2026, 1, 1)
        trades = []
        for day_i in range(60):
            d = base + timedelta(days=day_i)
            good_fwd = [(d + timedelta(days=1), 100.0, 111.0, 99.0, 110.5)]
            bad_fwd = [(d + timedelta(days=1), 100.0, 101.0, 94.0, 94.5)]
            trades.append(_make_trade(day_i * 2, d, good_fwd, deliv_delta=5.0, uw5=0.15))
            trades.append(_make_trade(day_i * 2 + 1, d, bad_fwd, deliv_delta=-6.0, uw5=0.55))

        train_set, oos_set, meta = split_purged_oos(trades)
        self.assertGreater(len(train_set), 0)
        self.assertGreater(len(oos_set), 0)
        self.assertGreater(min(t.asof_date for t in oos_set).isoformat(), meta["max_train_exit_date"])

        train_m = run_2x2_matrix(train_set)
        oos_m = run_2x2_matrix(oos_set)
        # Parity drift > 0.25% must fail promotion gate even if everything else were good
        promo = evaluate_promotion_gates(train_m, oos_m, int(meta["oos_dates"]), parity_drift_pct=1.2)
        self.assertEqual(promo["verdict"], "KEEP_IN_SHADOW")
        parity_gate = next(g for g in promo["gates"] if g["id"] == "baseline_parity")
        self.assertFalse(parity_gate["passed"])


if __name__ == "__main__":
    unittest.main()

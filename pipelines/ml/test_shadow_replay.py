import os
import sys
import unittest
from datetime import date, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from shadow_replay import (
    ReplayTrade,
    evaluate_promotion_gates,
    passes_delivery_fade_gate,
    run_2x2_matrix,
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
) -> ReplayTrade:
    return ReplayTrade(
        asset_id=f"asset-{idx}",
        asof_date=d,
        entry_session=d + timedelta(days=1),
        entry_price=100.0,
        initial_stop=95.0,
        target_price=110.0,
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
    def test_monotonic_stop_never_lowers_and_applies_next_bar_only(self):
        d0 = date(2026, 11, 1)
        # Day 1: rallies to 112 (+2.4R) -> sets trail for Day 2 to 112 - 5*1.1 = 106.5
        # Day 2: dips to 106.0 -> hits monotonic stop at 106.5 (not lowered!)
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

    def test_gap_through_stop_fills_at_open(self):
        d0 = date(2026, 11, 1)
        fwd = [
            (d0 + timedelta(days=1), 100.0, 102.0, 98.0, 101.0),
            (d0 + timedelta(days=2), 90.0, 96.0, 89.0, 94.0),  # gaps below 95 stop
        ]
        t = _make_trade(2, d0, fwd)
        out = simulate_single_trade(t, use_adaptive_trail=False, cost_bps_rt=30.0)
        self.assertEqual(out.exit_reason, "STOP")
        self.assertAlmostEqual(out.gross_return, -0.10, places=4)

    def test_right_censored_trade_flagged_when_fewer_than_max_days(self):
        d0 = date(2026, 12, 15)
        fwd = [
            (d0 + timedelta(days=1), 100.0, 102.0, 98.0, 101.0),
            (d0 + timedelta(days=2), 101.0, 103.0, 99.0, 102.0),
        ]
        t = _make_trade(3, d0, fwd)
        out = simulate_single_trade(t, use_adaptive_trail=False, max_days=15)
        self.assertTrue(out.right_censored)
        self.assertEqual(out.exit_reason, "RIGHT_CENSORED")

    def test_2x2_matrix_and_purged_oos_and_promotion_gates(self):
        base = date(2026, 1, 1)
        trades = []
        for day_i in range(60):
            d = base + timedelta(days=day_i)
            # Good delivery trade wins, bad delivery trade stops out
            good_fwd = [(d + timedelta(days=1), 100.0, 111.0, 99.0, 110.5)]
            bad_fwd = [(d + timedelta(days=1), 100.0, 101.0, 94.0, 94.5)]
            trades.append(_make_trade(day_i * 2, d, good_fwd, deliv_delta=5.0, uw5=0.15))
            trades.append(_make_trade(day_i * 2 + 1, d, bad_fwd, deliv_delta=-6.0, uw5=0.55))

        self.assertTrue(passes_delivery_fade_gate(trades[0]))
        self.assertFalse(passes_delivery_fade_gate(trades[1]))

        matrix = run_2x2_matrix(trades, max_positions=5)
        self.assertEqual(set(matrix.keys()), {"GATE_OFF_TRAIL_OFF", "GATE_OFF_TRAIL_ON", "GATE_ON_TRAIL_OFF", "GATE_ON_TRAIL_ON"})
        self.assertGreater(matrix["GATE_ON_TRAIL_OFF"]["portfolio_return_pct"], matrix["GATE_OFF_TRAIL_OFF"]["portfolio_return_pct"])

        train_set, oos_set, meta = split_purged_oos(trades, purge_sessions=15)
        self.assertGreater(len(train_set), 0)
        self.assertGreater(len(oos_set), 0)
        self.assertGreaterEqual((min(t.asof_date for t in oos_set) - max(t.asof_date for t in train_set)).days, 16)

        # With only ~9 OOS dates in 60-day fixture, promotion must fail closed (KEEP_IN_SHADOW)
        promo = evaluate_promotion_gates(run_2x2_matrix(oos_set), int(meta["oos_dates"]))
        self.assertEqual(promo["verdict"], "KEEP_IN_SHADOW")


if __name__ == "__main__":
    unittest.main()

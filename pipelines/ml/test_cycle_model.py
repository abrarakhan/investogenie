import os
import sys
import unittest
from datetime import date, timedelta

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from cycle_model import train_and_score_universe


def _build_cycle_stock(idx: int, start: date, n: int = 440, *, deliv_mode: str = "informative"):
    """Synthetic uptrend stock with recurring liquidity washouts (even=rebounds, odd=slower chop)."""
    dates = [start + timedelta(days=k) for k in range(n)]
    c = np.empty(n)
    o = np.empty(n)
    h = np.empty(n)
    l = np.empty(n)
    v = np.full(n, 1_000_000.0)
    deliv = np.full(n, np.nan)
    rng = np.random.default_rng(1000 + idx)
    px = 100.0
    strong_rebound = (idx % 2 == 0)
    offset = (idx * 3) % 29
    for k in range(n):
        phase = (k + offset) % 30
        if phase < 6:
            px *= 0.985 if strong_rebound else 0.982
            v[k] = 520_000.0 if strong_rebound else 1_450_000.0
            if deliv_mode == "informative":
                deliv[k] = (62.0 if strong_rebound else 22.0) + float(rng.normal(0.0, 1.5))
            elif deliv_mode == "short":
                if k >= n - 40:
                    deliv[k] = 50.0 + float(rng.normal(0.0, 2.0))
            elif deliv_mode == "noise":
                deliv[k] = 40.0 + float(rng.normal(0.0, 10.0))
        elif phase < 12:
            px *= 1.024 if strong_rebound else 0.996
            v[k] = 1_600_000.0 if strong_rebound else 900_000.0
            if deliv_mode != "short" or k >= n - 40:
                deliv[k] = 42.0 + float(rng.normal(0.0, 2.0))
        else:
            px *= 1.004 if strong_rebound else 1.008
            if deliv_mode != "short" or k >= n - 40:
                deliv[k] = 40.0 + float(rng.normal(0.0, 2.0))
        o[k] = px * 0.996
        h[k] = px * 1.01
        l[k] = px * 0.99
        c[k] = px
    return {
        "ticker": f"CYC{idx}",
        "name": f"Cycle Stock {idx}",
        "sector": "Industrials",
        "dates": dates,
        "o": o, "h": h, "l": l, "c": c, "v": v,
        "deliv_series": np.clip(deliv, 5.0, 99.0),
    }


class CycleModelTests(unittest.TestCase):
    def test_trains_walk_forward_and_scores_live_pullbacks(self):
        start = date(2025, 1, 1)
        universe = {f"a-{i}": _build_cycle_stock(i, start, n=460, deliv_mode="short") for i in range(28)}
        report = train_and_score_universe(universe, l2=5.0, top_k=5)
        self.assertGreater(report["samples"], 100)
        self.assertGreater(report["oos_samples"], 0)
        self.assertIsNotNone(report["oos_auc"])
        self.assertIn(report["verdict"], ("VALIDATED_EDGE", "RESEARCH_ONLY"))
        self.assertEqual(report["active_model"], "OHLCV_ONLY")
        self.assertEqual(report["delivery_model"]["status"], "COLLECTING_DATA")
        self.assertFalse(report["delivery_model"]["active"])
        self.assertEqual(len(report["top_feature_weights"]), 10)
        self.assertTrue(all("rebound_prob_pct" in c for c in report["candidates"]))

    def test_delivery_auto_activates_when_ready_and_improves_oos(self):
        start = date(2025, 1, 1)
        universe = {}
        for i in range(36):
            dates = [start + timedelta(days=k) for k in range(460)]
            c = np.empty(460)
            o = np.empty(460)
            h = np.empty(460)
            l = np.empty(460)
            v = np.full(460, 1_000_000.0)
            deliv = np.full(460, 40.0)
            rng = np.random.default_rng(700 + i)
            px = 100.0
            offset = (i * 3) % 29
            # Noisy prior drift so OHLCV alone cannot trivially separate cycles, while delivery predicts outcome
            for k in range(460):
                phase = (k + offset) % 30
                cycle_num = (k + offset) // 30
                is_winner = ((i * 7 + cycle_num * 3) % 2 == 0)
                if phase < 6:
                    px *= 0.985 + float(rng.normal(0.0, 0.003))
                    v[k] = float(rng.uniform(700_000.0, 1_300_000.0))
                    deliv[k] = (70.0 if is_winner else 18.0) + float(rng.normal(0.0, 2.0))
                elif phase < 12:
                    px *= (1.022 if is_winner else 0.986) + float(rng.normal(0.0, 0.003))
                    deliv[k] = 42.0 + float(rng.normal(0.0, 2.0))
                else:
                    px *= (1.007 if not is_winner else 1.005) + float(rng.normal(0.0, 0.008))
                    if is_winner and phase == 12:
                        px *= 0.92  # keep medium-term trend distribution matched across winner/loser cycles
                    elif not is_winner and phase == 12:
                        px *= 1.08
                    deliv[k] = 40.0 + float(rng.normal(0.0, 2.0))
                o[k] = px * 0.996
                h[k] = px * 1.01
                l[k] = px * 0.99
                c[k] = px
            universe[f"a-{i}"] = {
                "ticker": f"DLV{i}",
                "name": f"Delivery Stock {i}",
                "sector": "Industrials",
                "dates": dates,
                "o": o, "h": h, "l": l, "c": c, "v": v,
                "deliv_series": np.clip(deliv, 5.0, 99.0),
            }

        report = train_and_score_universe(
            universe,
            l2=5.0,
            top_k=5,
            deliv_min_dates=120,
            deliv_min_samples=100,
            deliv_min_coverage_pct=60.0,
            deliv_min_oos_samples=40,
        )
        dm = report["delivery_model"]
        self.assertEqual(dm["status"], "ACTIVE", msg=str(dm))
        self.assertTrue(dm["active"])
        self.assertEqual(report["active_model"], "OHLCV_DELIVERY")
        self.assertIn("comparison", dm)
        self.assertGreater(dm["comparison"]["with_delivery_oos_auc"], dm["comparison"]["ohlcv_only_oos_auc"])
        self.assertTrue(any(c["model_used"] == "OHLCV_DELIVERY" for c in report["candidates"]))

    def test_delivery_stays_off_when_noise_hurts_oos(self):
        start = date(2025, 1, 1)
        universe = {f"a-{i}": _build_cycle_stock(i, start, n=460, deliv_mode="noise") for i in range(28)}
        report = train_and_score_universe(
            universe,
            l2=5.0,
            top_k=5,
            deliv_min_dates=120,
            deliv_min_samples=100,
            deliv_min_coverage_pct=60.0,
            deliv_min_oos_samples=40,
        )
        dm = report["delivery_model"]
        self.assertEqual(dm["status"], "EVALUATED_REJECTED", msg=str(dm))
        self.assertFalse(dm["active"])
        self.assertEqual(report["active_model"], "OHLCV_ONLY")


if __name__ == "__main__":
    unittest.main()

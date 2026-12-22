import os
import sys
import unittest
from datetime import date, timedelta

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from cycle_model import train_and_score_universe


def _build_cycle_stock(idx: int, start: date, n: int = 440):
    """Synthetic uptrend stock with recurring liquidity washouts (even=rebounds, odd=slower chop)."""
    dates = [start + timedelta(days=k) for k in range(n)]
    c = np.empty(n)
    o = np.empty(n)
    h = np.empty(n)
    l = np.empty(n)
    v = np.full(n, 1_000_000.0)
    px = 100.0
    strong_rebound = (idx % 2 == 0)
    offset = (idx * 3) % 29
    for k in range(n):
        phase = (k + offset) % 30
        if phase < 6:
            px *= 0.985 if strong_rebound else 0.982
            v[k] = 520_000.0 if strong_rebound else 1_450_000.0
        elif phase < 12:
            px *= 1.024 if strong_rebound else 0.996
            v[k] = 1_600_000.0 if strong_rebound else 900_000.0
        else:
            px *= 1.004 if strong_rebound else 1.008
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
        "deliv_pct": 52.0 if strong_rebound else 31.0,
        "deliv_delta_10d": 4.5 if strong_rebound else -3.5,
    }


class CycleModelTests(unittest.TestCase):
    def test_trains_walk_forward_and_scores_live_pullbacks(self):
        start = date(2025, 1, 1)
        universe = {f"a-{i}": _build_cycle_stock(i, start, n=460) for i in range(28)}
        report = train_and_score_universe(universe, l2=5.0, top_k=5)
        self.assertGreater(report["samples"], 100)
        self.assertGreater(report["oos_samples"], 0)
        self.assertIsNotNone(report["oos_auc"])
        self.assertIn(report["verdict"], ("VALIDATED_EDGE", "RESEARCH_ONLY"))
        self.assertEqual(len(report["top_feature_weights"]), 10)
        self.assertTrue(all("rebound_prob_pct" in c for c in report["candidates"]))


if __name__ == "__main__":
    unittest.main()

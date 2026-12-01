import unittest

from strategy_math.historical_path import compute_historical_path


def _bars(n: int = 180):
    out = []
    p = 100.0
    for i in range(n):
        chg = [0.008, -0.003, 0.005, -0.002, 0.010][i % 5]
        c = p * (1.0 + chg)
        out.append((f"2026-01-{(i % 28) + 1:02d}", p, max(p, c) * 1.015, min(p, c) * 0.99, c))
        p = c
    return out


class HistoricalPathTests(unittest.TestCase):
    def test_computes_targets_days_to_peak_pullback_and_52w_headroom(self):
        res = compute_historical_path(_bars(), current_price=140.0, current_atr=4.0, move_1d=2.5, move_2d=4.0, horizon=10)
        self.assertEqual(res["sampleSize"], 20)
        self.assertGreater(res["medianTarget"], 140.0)
        self.assertGreaterEqual(res["target60"], res["medianTarget"])
        self.assertGreaterEqual(res["daysToPeak"], 1.0)
        self.assertLessEqual(res["daysToPeak"], 10.0)
        self.assertLessEqual(res["typicalPullbackPct"], 0.0)
        self.assertIsNotNone(res["high52w"])
        self.assertIsNotNone(res["headroom52wPct"])
        self.assertIsNotNone(res["sixMonthReturnPct"])

    def test_fails_closed_with_too_few_analogues_but_keeps_52w_high(self):
        res = compute_historical_path(_bars(25), current_price=110.0, current_atr=3.0, move_1d=1.0, move_2d=2.0, horizon=10)
        self.assertIsNone(res["medianTarget"])
        self.assertIsNone(res["target60"])
        self.assertIsNone(res["daysToPeak"])
        self.assertIsNotNone(res["high52w"])


if __name__ == "__main__":
    unittest.main()

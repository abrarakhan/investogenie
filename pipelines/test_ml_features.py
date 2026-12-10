import unittest
from decimal import Decimal

from ml.features import FeatureBar, build_feature_vector, liquidity_bucket


D = Decimal


class FeatureTests(unittest.TestCase):
    def test_normalized_vector_is_deterministic_and_has_no_raw_price(self):
        bars = [FeatureBar(D(i), D(i - 1), D(i + 1), D(i - 2), D("1000")) for i in range(10, 70)]
        metrics = {
            "atrPct": 2, "relativeStrength20Pct": 3.5, "volumeRatio": 1.7,
            "closeLocation": 0.8, "fiveDayReturnPct": 4, "tenDayReturnPct": 6,
            "stopRiskPct": 3, "entryExtensionAtr": 0.2, "circuitLikeSessions20": 1,
            "marketRegimePositive": True,
        }
        first = build_feature_vector(bars, metrics)
        second = build_feature_vector(bars, metrics)
        self.assertEqual(first, second)
        self.assertEqual(first["market_regime_positive"], 1)
        self.assertNotIn("ticker", first)
        self.assertNotIn("close", first)
        self.assertIsNotNone(first["macd_atr"])

    def test_liquidity_buckets_are_frozen(self):
        self.assertEqual(liquidity_bucket(None), "UNKNOWN")
        self.assertEqual(liquidity_bucket(D("49999999")), "LOW")
        self.assertEqual(liquidity_bucket(D("50000000")), "MEDIUM")
        self.assertEqual(liquidity_bucket(D("250000000")), "HIGH")


if __name__ == "__main__":
    unittest.main()


class CollectorExitTests(unittest.TestCase):
    def test_fails_only_when_nothing_usable(self):
        import pathlib
        import sys

        sys.path.insert(0, str(pathlib.Path(__file__).parent / "ml"))
        from collect_snapshots import should_fail

        self.assertTrue(should_fail(0, 0, 5))      # every candidate unusable
        self.assertTrue(should_fail(5, 0, 10))     # majority unusable (systemic failure)
        self.assertFalse(should_fail(0, 350, 5))   # already captured, a few unusable
        self.assertFalse(should_fail(10, 0, 5))
        self.assertFalse(should_fail(0, 0, 0))


class CollectorCorruptBarTests(unittest.TestCase):
    def test_corrupt_bars_make_the_candidate_unusable_instead_of_crashing(self):
        import decimal
        import pathlib
        import sys
        from unittest import mock

        sys.path.insert(0, str(pathlib.Path(__file__).parent / "ml"))
        import collect_snapshots as cs

        class Cur:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        class Conn:
            def cursor(self):
                return Cur()

        snapshot = {"asset_id": "a1", "metrics": {}, "snapshot_id": 1, "status": "WAIT_FOR_ENTRY",
                    "data_cutoff": None, "calendar_version": "v"}
        # NULL volume in a stored bar: str(None) -> Decimal raises InvalidOperation.
        with mock.patch.object(cs, "load_snapshots", return_value=[snapshot]), \
             mock.patch.object(cs, "load_bars", side_effect=decimal.InvalidOperation("None")):
            self.assertEqual(cs.collect(Conn(), "run", "IN", "2026-12-09"), (0, 0, 1))

    def test_null_volume_row_raises_arithmetic_error_in_load_bars(self):
        import pathlib
        import sys

        sys.path.insert(0, str(pathlib.Path(__file__).parent / "ml"))
        import collect_snapshots as cs

        class Cur:
            def execute(self, *a):
                pass

            def fetchall(self):
                return [(1, 2, 0.5, 1.5, None)]

        with self.assertRaises(ArithmeticError):
            cs.load_bars(Cur(), "a1", "2026-12-09")

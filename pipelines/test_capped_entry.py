import unittest

from strategy_math.capped_entry import assess


class CappedEntryTests(unittest.TestCase):
    def setUp(self):
        self.bars = [
            {"high": h, "low": h - 3, "close": h - 1}
            for h in [96, 97, 98, 120, 99, 98, 99, 98, 97, 101, 99, 100]
        ]

    def test_pullback_reclaim_and_price_cap(self):
        inputs = dict(bars=self.bars, mode="pullback", verified=True, ask=101, last=101)
        ready = assess(inputs)
        self.assertEqual(ready["state"], "Entry zone")
        self.assertEqual(ready["trigger"], 100)
        self.assertEqual(ready["stop"], 96)
        self.assertEqual(ready["resistance"], 120)
        self.assertEqual(ready["maximumEntry"], 103.68)
        self.assertEqual(assess({**inputs, "ask": 104})["state"], "Extended · wait for retest")
        self.assertEqual(assess({**inputs, "last": 99})["state"], "Waiting for reclaim")
        self.assertEqual(assess({**inputs, "verified": False})["state"], "Quote unverified")

    def test_breakout_waits_for_existing_setup_gate(self):
        inputs = dict(bars=self.bars, mode="breakout", verified=True, ask=101, last=101, trigger=100, stop=97)
        self.assertEqual(assess(inputs)["state"], "Entry zone")
        self.assertEqual(assess({**inputs, "setupReady": False})["state"], "Waiting for breakout")

    def test_missing_overhead_resistance_stays_watch_only(self):
        inputs = dict(bars=self.bars, mode="breakout", verified=True, ask=121, last=121, trigger=121, stop=110)
        self.assertIsNone(assess(inputs)["maximumEntry"])

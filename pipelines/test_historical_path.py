import unittest

from india_quotes_sync import latest_quotes_guard_sql
from strategy_math.historical_path import (
    compute_historical_path,
    enrich_assets_with_historical_path,
    filter_bars_before_cutoff,
)


def _bars(n: int = 240, start_price: float = 100.0):
    out = []
    p = start_price
    for i in range(n):
        chg = [0.008, -0.003, 0.005, -0.002, 0.010][i % 5]
        c = p * (1.0 + chg)
        month = (i // 28) + 1
        day = (i % 28) + 1
        out.append((f"2026-{month:02d}-{day:02d}", p, max(p, c) * 1.015, min(p, c) * 0.99, c))
        p = c
    return out


class HistoricalPathTests(unittest.TestCase):
    def test_computes_targets_days_to_peak_pullback_and_52w_headroom(self):
        bars = _bars(240)
        cur_p = bars[-1][4] * 1.01
        res = compute_historical_path(bars, current_price=cur_p, current_atr=4.0, move_1d=2.5, move_2d=4.0, horizon=10)
        self.assertEqual(res["sampleSize"], 20)
        self.assertGreater(res["medianTarget"], cur_p)
        self.assertGreaterEqual(res["target60"], res["medianTarget"])
        self.assertGreaterEqual(res["daysToPeak"], 1.0)
        self.assertLessEqual(res["daysToPeak"], 10.0)
        self.assertLessEqual(res["typicalPullbackPct"], 0.0)
        self.assertIsNotNone(res["high52w"])
        self.assertIsNotNone(res["headroom52wPct"])
        self.assertIsNotNone(res["sixMonthReturnPct"])

    def test_fails_closed_below_sample_size_threshold_but_keeps_52w_high(self):
        bars = _bars(60)
        cur_p = bars[-1][4]
        res = compute_historical_path(bars, current_price=cur_p, current_atr=3.0, move_1d=1.0, move_2d=2.0, horizon=10)
        self.assertLess(res["sampleSize"], 12)
        self.assertIsNone(res["medianTarget"])
        self.assertIsNone(res["target60"])
        self.assertIsNone(res["daysToPeak"])
        self.assertIsNotNone(res["high52w"])

    def test_filter_bars_before_cutoff_prevents_mixed_date_lookahead(self):
        bars = [
            ("2026-11-25", 100.0, 102.0, 99.0, 101.0),
            ("2026-11-26", 101.0, 105.0, 100.0, 104.0),
            ("2026-11-27", 104.0, 120.0, 103.0, 118.0),
        ]
        filtered = filter_bars_before_cutoff(bars, "2026-11-27")
        self.assertEqual([b[0] for b in filtered], ["2026-11-25", "2026-11-26"])

    def test_enrich_assets_handles_missing_cutoffs_without_raising(self):
        self.assertEqual(enrich_assets_with_historical_path(None, [{"assetId": "a1", "currentPrice": 100.0}]), {})

    def test_split_discontinuity_is_normalized_for_52w_high_and_6m_return(self):
        # Simulate a 2:1 raw split halfway through history (200 -> 100)
        bars = []
        for i in range(60):
            p = 200.0 if i < 30 else 100.0
            bars.append((f"2026-0{(i // 28) + 1}-{(i % 28) + 1:02d}", p, p * 1.02, p * 0.98, p))
        res = compute_historical_path(bars, current_price=102.0, current_atr=2.0, move_1d=2.0, move_2d=2.0, horizon=5)
        # Without split normalization, high52w would be ~204; normalized it must be ~102
        self.assertLess(res["high52w"], 110.0)
        self.assertGreater(res["sixMonthReturnPct"], -5.0)

    def test_unexplained_split_drop_increments_counter_only_when_missing_from_actions(self):
        import strategy_math.historical_path as hp
        bars = []
        for i in range(60):
            p = 200.0 if i < 30 else 100.0
            bars.append((f"2026-0{(i // 28) + 1}-{(i % 28) + 1:02d}", p, p * 1.02, p * 0.98, p))
        before = hp.UNEXPLAINED_SPLIT_DROPS_COUNT
        # With matching corporate action -> heuristic does NOT fire
        hp.compute_historical_path(
            bars, current_price=102.0, current_atr=2.0, move_1d=2.0, move_2d=2.0,
            horizon=5, actions=[(bars[30][0], 2.0, "UNADJUSTED")], asset_label="KNOWN_SPLIT",
        )
        self.assertEqual(hp.UNEXPLAINED_SPLIT_DROPS_COUNT, before)
        # Without corporate action -> heuristic fires and increments counter
        hp.compute_historical_path(
            bars, current_price=102.0, current_atr=2.0, move_1d=2.0, move_2d=2.0,
            horizon=5, actions=None, asset_label="MISSING_SPLIT",
        )
        self.assertEqual(hp.UNEXPLAINED_SPLIT_DROPS_COUNT, before + 1)

    def test_adjusted_bars_rescaled_exactly_with_unadjusted_close_factor(self):
        # Simulate adjusted US bars (e.g. 5:4 dividend/bonus factor = 1.25) vs live unadjusted quote 125
        bars = []
        for i in range(60):
            p = 100.0
            bars.append((f"2026-0{(i // 28) + 1}-{(i % 28) + 1:02d}", p, 104.0, 98.0, p))
        res = compute_historical_path(
            bars, current_price=125.0, current_atr=3.0, move_1d=0.0, move_2d=0.0,
            horizon=5, tick=0.01, price_scale=1.25,
        )
        # 104 * 1.25 = 130.0 exact 52W high on unadjusted scale
        self.assertAlmostEqual(res["high52w"], 130.0, places=2)
        self.assertAlmostEqual(res["sixMonthReturnPct"], 0.0, places=1)

    def test_genuine_upward_gap_is_not_misread_as_split(self):
        # Raw bars with a genuine +90% upward gap must NOT rescale older bars upward
        bars = []
        for i in range(40):
            p = 100.0 if i < 20 else 190.0
            bars.append((f"2026-0{(i // 28) + 1}-{(i % 28) + 1:02d}", p, p * 1.02, p * 0.98, p))
        res = compute_historical_path(bars, current_price=190.0, current_atr=5.0, move_1d=0.0, move_2d=0.0, horizon=5)
        self.assertGreater(res["sixMonthReturnPct"], 80.0)

    def test_post_close_quote_guard_sql_survives_execute_values_templating(self):
        # execute_values splits the statement on psycopg2's %-placeholders; a bare '%BHAVCOPY%' raised
        # "unsupported format character 'B'" at the first post-close upsert.
        from psycopg2.extras import _split_sql

        for post_close in (False, True):
            sql = f"insert into t (a) values %s on conflict (a) do update set a=excluded.a {latest_quotes_guard_sql(post_close)}"
            _split_sql(sql.encode())  # raises ValueError on an unescaped percent sign

    def test_post_close_quote_guard_sql_protects_final_quotes_and_deviant_breeze_overwrites(self):
        intraday_sql = latest_quotes_guard_sql(post_close=False)
        self.assertIn("BREEZE_LIVE", intraday_sql)
        post_close_sql = latest_quotes_guard_sql(post_close=True, max_breeze_deviation=0.05)
        self.assertIn("%%BHAVCOPY%%", post_close_sql)
        self.assertIn("%%EOD%%", post_close_sql)
        # BREEZE_LIVE may be refreshed only when the new price is within the deviation limit.
        self.assertIn("abs(excluded.price / public.latest_quotes.price - 1) > 0.05", post_close_sql)
        self.assertIn("public.latest_quotes.price > 0", post_close_sql)


if __name__ == "__main__":
    unittest.main()

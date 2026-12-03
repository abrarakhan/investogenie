import unittest
from datetime import date

import pandas as pd

from corporate_actions_sync import (
    record_asset_attempts,
    classify_action_verdict,
    load_unchecked_assets,
    split_rows,
)
from strategy_math.historical_path import apply_corporate_actions, compute_historical_path


def _bars(n=300, start=100.0, step=0.004, offset=0):
    """Gently trending daily bars with a deterministic wobble: (date, o, h, l, c). Dates increase with i+offset."""
    out, price = [], start
    for k in range(n):
        i = k + offset
        wobble = [0.006, -0.004, 0.003, -0.002, 0.005][k % 5]
        close = price * (1 + step + wobble)
        month, day = (i // 28) % 12 + 1, i % 28 + 1
        out.append((f"{2025 + i // 336}-{month:02d}-{day:02d}", price, max(price, close) * 1.004, min(price, close) * 0.996, close))
        price = close
    return out


def _with_unadjusted_drop(bars, index, ratio):
    """Rescale every bar from `index` on down by `ratio`, as a raw (unadjusted) feed shows after a bonus/split."""
    return bars[:index] + [(d, o / ratio, h / ratio, l / ratio, c / ratio) for d, o, h, l, c in bars[index:]]


class ApplyCorporateActionsTests(unittest.TestCase):
    def setUp(self):
        self.base = _bars()
        self.index = 200
        self.ex_date = self.base[self.index][0]

    def test_unadjusted_bonus_is_rescaled_so_the_series_is_continuous(self):
        for ratio in (1.25, 1.2, 1.5, 2.0, 5.0):  # 5:4, 6:5, 3:2, 2:1, 5:1
            raw = _with_unadjusted_drop(self.base, self.index, ratio)
            fixed, ambiguous = apply_corporate_actions(raw, [(self.ex_date, ratio)])
            self.assertFalse(ambiguous, ratio)
            # Bars before the ex-date are divided by the ratio, so the whole series is the original continuous
            # one expressed on the post-ex price level; post-ex bars are untouched.
            for got, original in zip(fixed, self.base):
                for got_value, original_value in zip(got[1:], original[1:]):
                    self.assertAlmostEqual(got_value, original_value / ratio, places=6)
            self.assertEqual(fixed[self.index], raw[self.index])

    def test_already_adjusted_series_is_left_alone(self):
        fixed, ambiguous = apply_corporate_actions(self.base, [(self.ex_date, 1.25)])
        self.assertFalse(ambiguous)
        self.assertEqual(fixed, self.base)

    def test_real_circuit_drop_without_a_known_action_is_never_touched(self):
        raw = _with_unadjusted_drop(self.base, self.index, 1.25)  # a -20% gap that is NOT a bonus
        fixed, ambiguous = apply_corporate_actions(raw, [])
        self.assertFalse(ambiguous)
        self.assertEqual(fixed, raw)
        fixed, ambiguous = apply_corporate_actions(raw, None)
        self.assertEqual(fixed, raw)

    def test_consolidation_scales_older_prices_up(self):
        raw = _with_unadjusted_drop(self.base, self.index, 0.1)  # 1:10 consolidation: price x10 after
        fixed, ambiguous = apply_corporate_actions(raw, [(self.ex_date, 0.1)])
        self.assertFalse(ambiguous)
        self.assertAlmostEqual(fixed[0][4], raw[0][4] * 10, places=6)

    def test_indecisive_ex_date_move_is_ambiguous(self):
        # A 5:4 bonus whose ex-date open is only -10% from the prior close fits neither hypothesis cleanly.
        bars = list(self.base)
        d, o, h, l, c = bars[self.index]
        prior_close = bars[self.index - 1][4]
        bars[self.index] = (d, prior_close * 0.90, max(h, prior_close), min(l, prior_close * 0.88), prior_close * 0.91)
        _, ambiguous = apply_corporate_actions(bars, [(self.ex_date, 1.25)])
        self.assertTrue(ambiguous)

    def test_tiny_ratios_are_ignored_not_guessed(self):
        raw = _with_unadjusted_drop(self.base, self.index, 1.1)  # 11:10 bonus: indistinguishable from noise
        fixed, ambiguous = apply_corporate_actions(raw, [(self.ex_date, 1.1)])
        self.assertFalse(ambiguous)
        self.assertEqual(fixed, raw)

    def test_ex_date_after_last_bar_uses_the_live_price_as_the_post_ex_observation(self):
        old_scale = self.base  # bars all on the old scale; ex-date is today, after the last bar
        today = "2027-06-01"
        live_after_bonus = old_scale[-1][4] / 1.25 * 1.004
        fixed, ambiguous = apply_corporate_actions(
            old_scale, [(today, 1.25)], current_price=live_after_bonus, as_of=today
        )
        self.assertFalse(ambiguous)
        self.assertAlmostEqual(fixed[-1][4], old_scale[-1][4] / 1.25, places=6)
        # The same action with an earlier as_of is still in the future: nothing to do.
        fixed, ambiguous = apply_corporate_actions(
            old_scale, [(today, 1.25)], current_price=live_after_bonus, as_of="2027-05-31"
        )
        self.assertEqual(fixed, old_scale)
        self.assertFalse(ambiguous)

    def test_profile_uses_the_adjusted_scale_and_is_withheld_when_ambiguous(self):
        ratio = 1.25
        # Rally to a peak, then drift sideways: the pre-bonus peak is a phantom 52-week ceiling if the
        # bonus drop is not undone.
        rally = _bars(200, 100.0, 0.0025)
        sideways = _bars(100, rally[-1][4], -0.0016, offset=200)
        base = rally + sideways
        index, ex_date = 200, base[200][0]
        raw = _with_unadjusted_drop(base, index, ratio)
        current = raw[-1][4] * 1.002
        kwargs = dict(current_price=current, current_atr=current * 0.02, move_1d=0.3, move_2d=0.6, horizon=10)
        without = compute_historical_path(raw, **kwargs)
        with_action = compute_historical_path(raw, actions=[(ex_date, ratio)], **kwargs)
        self.assertGreater(without["headroom52wPct"], 15.0)  # phantom ceiling ~25% above the price
        self.assertLess(with_action["headroom52wPct"], 8.0)  # real ceiling is near the price
        self.assertGreater(without["high52w"], with_action["high52w"] * 1.1)

        ambiguous_bars = list(base)
        prior_close = ambiguous_bars[index - 1][4]
        d, o, h, l, c = ambiguous_bars[index]
        ambiguous_bars[index] = (d, prior_close * 0.90, max(h, prior_close), prior_close * 0.88, prior_close * 0.91)
        withheld = compute_historical_path(
            ambiguous_bars,
            current_price=ambiguous_bars[-1][4],
            current_atr=2.0,
            move_1d=0.0,
            move_2d=0.0,
            actions=[(ex_date, ratio)],
        )
        self.assertEqual(withheld["withheldReason"], "corporate_action_ambiguous")
        self.assertEqual(withheld["sampleSize"], 0)
        self.assertIsNone(withheld["high52w"])


class SplitRowsTests(unittest.TestCase):
    def test_parses_yahoo_split_series_and_skips_noise(self):
        index = pd.to_datetime(
            ["2023-01-02", "2024-12-03", "2025-02-03", "2025-03-03", "2025-04-01", "2025-05-02"]
        ).tz_localize("Asia/Kolkata")
        series = pd.Series([2.0, 1.25, 0.0, 1.0, float("nan"), 5000.0], index=index)
        rows = split_rows("asset-1", series, since=date(2024, 1, 1))
        self.assertEqual(rows, [("asset-1", date(2024, 12, 3), 1.25, "YAHOO_FINANCE_SPLITS")])

    def test_keeps_fractional_bonus_ratios_and_reverse_splits(self):
        index = pd.to_datetime(["2025-01-02", "2025-02-03"]).tz_localize("Asia/Kolkata")
        series = pd.Series([4 / 3, 0.1], index=index)
        rows = split_rows("a", series, since=date(2024, 1, 1))
        self.assertEqual([r[2] for r in rows], [round(4 / 3, 6), 0.1])


    def test_ex_date_today_recomputes_move_1d_after_split_adjustment(self):
        # 200-bar flat series at 200.0; 2:1 split happens today (live price 101.0 = +1% adjusted, NOT -49.5% raw)
        bars = [
            (f"2026-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}", 200.0, 204.0, 198.0, 200.0)
            for i in range(180)
        ]
        # Pass a phantom raw move_1d=-49.5; compute_historical_path should recompute from rescaled bars
        res = compute_historical_path(
            bars,
            current_price=101.0,
            current_atr=2.0,
            move_1d=-49.5,
            move_2d=-49.5,
            horizon=5,
            actions=[("2026-12-01", 2.0)],
            as_of="2026-12-01",
        )
        self.assertNotIn("withheldReason", res)
        self.assertAlmostEqual(res["high52w"], 102.0, places=2)
        self.assertIsNotNone(res["medianTarget"])

    def test_ratio_of_ratios_classifies_small_bonus_even_with_market_move_and_later_split(self):
        # 1.05x bonus on ex-date where the stock also rallied +4% on ex-date, AND later had a 2:1 split
        # Yahoo adjusted closes: pre=50.0, post=52.0 (yahoo_pre/yahoo_post = 50/52)
        # Our unadjusted bars: pre=105.0, post=104.0 (our_pre/our_post = 105/104 = 1.05 * 50/52)
        self.assertEqual(
            classify_action_verdict(1.05, our_pre=105.0, our_post=104.0, yahoo_pre=50.0, yahoo_post=52.0),
            "UNADJUSTED",
        )
        # Already-adjusted bars: pre=100.0, post=104.0 (our_pre/our_post = 100/104 = 50/52)
        self.assertEqual(
            classify_action_verdict(1.05, our_pre=100.0, our_post=104.0, yahoo_pre=50.0, yahoo_post=52.0),
            "ADJUSTED",
        )
        # 1.125x (9:8) bonus unadjusted
        self.assertEqual(
            classify_action_verdict(1.125, our_pre=112.5, our_post=100.0, yahoo_pre=50.0, yahoo_post=50.0),
            "UNADJUSTED",
        )

    def test_stored_unadjusted_verdict_applies_small_1_05x_bonus(self):
        bars = [
            ("2026-08-01", 105.0, 106.0, 104.0, 105.0),
            ("2026-08-02", 100.0, 101.0, 99.0, 100.0),
        ]
        adjusted, ambiguous = apply_corporate_actions(bars, [("2026-08-02", 1.05, "UNADJUSTED")])
        self.assertFalse(ambiguous)
        self.assertAlmostEqual(adjusted[0][4], 100.0, places=2)
        self.assertAlmostEqual(adjusted[1][4], 100.0, places=2)

        untouched, ambiguous2 = apply_corporate_actions(bars, [("2026-08-02", 1.05, "ADJUSTED")])
        self.assertFalse(ambiguous2)
        self.assertAlmostEqual(untouched[0][4], 105.0, places=2)


class _FakeCursor:
    def __init__(self, rows):
        self.rows = rows
        self.executed = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self.executed.append((sql, params))

    def fetchall(self):
        return self.rows


class _FakeConn:
    def __init__(self, rows):
        self.cursor_obj = _FakeCursor(rows)

    def cursor(self):
        return self.cursor_obj


class UncheckedAssetsTests(unittest.TestCase):
    def test_builds_real_asset_objects_skips_excluded_and_honours_the_limit(self):
        # Regression: this raised TypeError (Asset has no ledger_open) on every nightly run.
        conn = _FakeConn([("a1", "AAA"), ("a2", "BBB"), ("a3", "CCC"), ("a4", "DDD")])
        assets = load_unchecked_assets(conn, "NSE", 2, {"a2"})
        self.assertEqual([(a.asset_id, a.ticker, a.previous_close) for a in assets], [("a1", "AAA", None), ("a3", "CCC", None)])
        sql, params = conn.cursor_obj.executed[0]
        self.assertIn("corporate_actions_checked_at is null", sql)
        self.assertEqual(params[0], "NSE")
        self.assertEqual(params[-1], 3)  # limit + excluded count, so exclusions cannot shrink the batch

    def test_zero_limit_does_no_query(self):
        conn = _FakeConn([])
        self.assertEqual(load_unchecked_assets(conn, "NSE", 0, set()), [])
        self.assertEqual(conn.cursor_obj.executed, [])

    def test_partial_batch_records_attempts_but_only_checks_answered_assets(self):
        from types import SimpleNamespace

        conn = _FakeConn([])
        conn.commit = lambda: None
        batch = [SimpleNamespace(asset_id=asset_id) for asset_id in ("x", "y", "z")]
        record_asset_attempts(conn, batch, {"x": []})
        self.assertEqual(conn.cursor_obj.executed[0][1], (["x"], ["x", "y", "z"]))


if __name__ == "__main__":
    unittest.main()


class StaleVerdictTests(unittest.TestCase):
    @staticmethod
    def _bars(pre, post, n=30):
        days = [f"2026-01-{d:02d}" for d in range(1, n + 1)]
        out = []
        for i, d in enumerate(days):
            px = pre if i < 15 else post
            out.append((d, px, px * 1.01, px * 0.99, px))
        return out

    def test_unadjusted_verdict_contradicted_by_flat_bars_is_not_applied(self):
        # Verdict says "still carries the drop", but bars show no drop at the 2:1 ex-date:
        # the history was rebuilt since. Dividing again would halve the pre-split history.
        bars = self._bars(100.0, 100.0)
        out, ambiguous = apply_corporate_actions(bars, [("2026-01-16", 2.0, "UNADJUSTED")])
        self.assertFalse(ambiguous)
        self.assertEqual(out[0][4], 100.0)

    def test_adjusted_verdict_contradicted_by_a_real_drop_is_overridden(self):
        bars = self._bars(100.0, 50.0)
        out, _ = apply_corporate_actions(bars, [("2026-01-16", 2.0, "ADJUSTED")])
        self.assertAlmostEqual(out[0][4], 50.0)

    def test_consistent_verdicts_are_unchanged(self):
        out, _ = apply_corporate_actions(self._bars(100.0, 50.0), [("2026-01-16", 2.0, "UNADJUSTED")])
        self.assertAlmostEqual(out[0][4], 50.0)
        out, _ = apply_corporate_actions(self._bars(100.0, 100.0), [("2026-01-16", 2.0, "ADJUSTED")])
        self.assertEqual(out[0][4], 100.0)

    def test_small_ratio_verdict_is_trusted_without_price_evidence(self):
        # 1.05x is within noise: the stored verdict must still decide.
        out, _ = apply_corporate_actions(self._bars(105.0, 100.0), [("2026-01-16", 1.05, "UNADJUSTED")])
        self.assertAlmostEqual(out[0][4], 100.0)


class MisdatedActionHintTests(unittest.TestCase):
    def test_flags_action_far_from_the_drop(self):
        from strategy_math.historical_path import _nearest_action_hint

        hint = _nearest_action_hint("2025-01-01", [("2025-07-04", 2.0, "ADJUSTED")])
        self.assertIn("possibly_misdated", hint)
        self.assertIn("offset=184d", hint)

    def test_close_action_is_not_flagged_and_none_is_handled(self):
        from strategy_math.historical_path import _nearest_action_hint

        self.assertNotIn("possibly_misdated", _nearest_action_hint("2025-01-01", [("2025-01-03", 2.0, None)]))
        self.assertIsNone(_nearest_action_hint("2025-01-01", None))

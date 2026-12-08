import unittest
from datetime import datetime, timedelta, timezone

from pipelines.trend_continuation import (
    Bar, MarketContext, assess_trend_continuation, build_market_contexts, execution_data_verified,
    india_session_minutes, session_volume_share,
)


def bars(closes, volumes):
    result = []
    for index, (close, volume) in enumerate(zip(closes, volumes), 1):
        result.append(Bar(f"2026-10-{index:02d}", close - 1, close + 2, close - 2, close, volume))
    return result


class TrendContinuationTests(unittest.TestCase):
    def test_indhotel_style_impulse_is_detected(self):
        history = [700 + index * 0.5 for index in range(22)] + [725, 741, 772]
        volumes = [1_000_000] * 22 + [1_700_000, 5_000_000, 9_300_000]
        result = assess_trend_continuation(bars(history, volumes))
        self.assertIn(result["status"], ("IMPULSE_DETECTED", "CONTINUATION_WATCH", "TREND_CONTINUATION_READY", "EXTENDED_RISK"))
        self.assertGreaterEqual(result["metrics"]["move3_atr"], 1.5)

    def test_orderly_pullback_is_found_but_watch_only(self):
        # The base drifts up with periodic down closes; a straight ramp reads as a
        # spent move under the v8 exhaustion ceiling and never reaches the pullback rule.
        history = [100 + index * 0.35 - (1.2 if index % 3 == 2 else 0) for index in range(21)]
        history += [108, 110, 113, 111.5]
        volumes = [100_000] * 21 + [180_000, 190_000, 175_000, 160_000]
        result = assess_trend_continuation(bars(history, volumes))
        self.assertLess(result["metrics"]["midway_rsi_14"], 80, "fixture must not be exhausted")
        self.assertEqual(result["status"], "CONTINUATION_WATCH")
        self.assertFalse(result["ready"])
        self.assertIsNone(result["entry"])
        self.assertTrue(result["metrics"]["pullback"])
        self.assertTrue(result["metrics"]["pullback_setup"])

    def test_pullback_sold_into_the_close_is_not_an_entry(self):
        # Same pullback as above, but the session reverses and closes near its low.
        history = [100 + index * 0.3 for index in range(21)] + [108, 110, 113]
        volumes = [100_000] * 21 + [180_000, 190_000, 175_000]
        reversal = Bar("2026-10-25", 113.0, 113.5, 111.3, 111.5, 160_000)
        result = assess_trend_continuation(bars(history, volumes) + [reversal])
        self.assertFalse(result["ready"])
        self.assertFalse(result["metrics"]["pullback"])

    def test_chase_is_blocked(self):
        history = [100 + index * 0.1 for index in range(22)] + [108, 116, 126]
        volumes = [100_000] * 22 + [250_000, 300_000, 350_000]
        result = assess_trend_continuation(bars(history, volumes))
        self.assertEqual(result["status"], "EXTENDED_RISK")
        self.assertFalse(result["ready"])

    def test_countertrend_rebound_cannot_be_continuation_ready(self):
        history = [150 - index * 1.5 for index in range(21)] + [112, 125, 141, 136]
        volumes = [100_000] * 21 + [180_000, 220_000, 2_500_000, 180_000]
        result = assess_trend_continuation(bars(history, volumes))
        self.assertIn(result["status"], ("IMPULSE_DETECTED", "EXTENDED_RISK"))
        self.assertFalse(result["ready"])
        self.assertFalse(result["metrics"]["established_pre_impulse_trend"])
        self.assertTrue(any("pre-impulse EMA20" in reason for reason in result["reasons"]))

    def test_ready_requires_a_fresh_breeze_quote(self):
        now = datetime.now(timezone.utc)
        self.assertTrue(execution_data_verified("BREEZE_LIVE", now - timedelta(minutes=2), now))
        self.assertFalse(execution_data_verified("BREEZE_LIVE", now - timedelta(minutes=6), now))
        self.assertFalse(execution_data_verified("YAHOO_FINANCE_LIVE", now, now))

    def test_low_volume_path_is_evaluated_without_an_exception(self):
        history = [100 + index * 0.1 for index in range(25)]
        result = assess_trend_continuation(bars(history, [100_000] * 25))
        self.assertEqual(result["status"], "NOT_QUALIFIED")


def drifting_base(count, start, step, *, date_prefix="2026-08", volume=100_000, dip=0.6, dip_every=4):
    """An uptrending base that still has down sessions in it.

    Real stocks do not rise every session; a fixture that does has a 14-day RSI of 100
    and trips the v8 exhaustion ceiling before the rule under test is ever reached.
    The drift is the trend these tests need, and the periodic down close is what keeps
    the fixture a plausible stock rather than a straight line.
    """
    out = []
    for index in range(count):
        close = start + index * step - (dip if index % dip_every == dip_every - 1 else 0)
        out.append(Bar(f"{date_prefix}-{index:02d}", close, close + 0.6, close - 0.6, close, volume))
    return out


def range_base(sessions=60, volume=100_000):
    """A sideways base around 100 with a 20-session high of 100.75."""
    result = []
    for index in range(sessions):
        close = 100 + ((index % 3) - 1) * 0.25
        result.append(Bar(f"2026-08-{index:02d}", close, close + 0.75, close - 0.75, close, volume))
    return result


IGNITION = Bar("2026-10-29", 100.2, 104.2, 100.0, 104.0, 300_000)


class DayTwoBreakoutTests(unittest.TestCase):
    def test_two_session_staircase_is_surfaced_before_full_ignition(self):
        base = drifting_base(60, 95, 0.1)
        first = Bar("2026-10-28", 99.7, 100.9, 99.5, 100.7, 90_000)
        second = Bar("2026-10-29", 100.7, 102.3, 100.6, 102.0, 120_000)
        result = assess_trend_continuation(base + [first, second])
        self.assertEqual(result["status"], "IMPULSE_DETECTED")
        self.assertFalse(result["ready"])
        self.assertTrue(result["metrics"]["developing_staircase"])
        self.assertTrue(any("Developing staircase" in reason for reason in result["reasons"]))

    def test_developing_staircase_rejects_a_weak_close(self):
        base = [Bar(f"2026-08-{index:02d}", 95 + index * 0.08, 95.6 + index * 0.08,
                    94.6 + index * 0.08, 95 + index * 0.08, 100_000) for index in range(60)]
        first = Bar("2026-10-28", 99.7, 100.9, 99.5, 100.7, 90_000)
        weak = Bar("2026-10-29", 100.7, 102.8, 100.6, 101.0, 120_000)
        result = assess_trend_continuation(base + [first, weak])
        self.assertFalse(result["metrics"].get("developing_staircase", False))

    def test_day_one_ignition_is_flagged_for_day_two(self):
        result = assess_trend_continuation(range_base() + [IGNITION])
        self.assertEqual(result["status"], "IMPULSE_DETECTED")
        self.assertFalse(result["ready"])
        self.assertTrue(result["metrics"]["early_breakout"])

    def test_two_session_launch_is_an_ignition(self):
        # Saregama-style: a firm push, then a breakout close that alone is under 1.5 ATR.
        push = Bar("2026-10-28", 100.0, 101.9, 99.9, 101.8, 110_000)
        breakout = Bar("2026-10-29", 101.8, 103.0, 101.6, 102.9, 250_000)
        result = assess_trend_continuation(range_base() + [push, breakout])
        self.assertEqual(result["status"], "IMPULSE_DETECTED")
        self.assertEqual(result["metrics"]["launch_sessions"], 2)
        confirm = Bar("2026-10-30", 102.9, 103.6, 102.4, 103.3, 120_000)
        ready = assess_trend_continuation(range_base() + [push, breakout, confirm])
        self.assertEqual(ready["status"], "TREND_CONTINUATION_READY")

    def test_three_session_staircase_is_an_ignition(self):
        # MBAPL-style: three rising sessions out of the base, the last trading through
        # the 20-session high on its heaviest volume and closing just under it.
        dip = Bar("2026-10-26", 98.0, 98.6, 97.6, 98.0, 100_000)
        staircase = [
            Bar("2026-10-27", 98.0, 99.3, 97.9, 99.0, 110_000),
            Bar("2026-10-28", 99.0, 100.2, 98.8, 99.9, 120_000),
            Bar("2026-10-29", 99.9, 101.3, 99.9, 100.8, 180_000),
        ]
        series = range_base() + [dip] + staircase
        result = assess_trend_continuation(series)
        self.assertEqual(result["status"], "IMPULSE_DETECTED")
        self.assertEqual(result["metrics"]["launch_sessions"], 3)
        confirm = Bar("2026-10-30", 101.0, 101.6, 100.8, 101.4, 30_000)
        ready = assess_trend_continuation(series + [confirm], session_minutes=60)
        self.assertEqual(ready["status"], "TREND_CONTINUATION_READY")
        below = Bar("2026-10-30", 100.8, 100.9, 100.65, 100.7, 30_000)
        waiting = assess_trend_continuation(series + [below], session_minutes=60)
        self.assertEqual(waiting["status"], "CONTINUATION_WATCH")
        self.assertFalse(waiting["ready"])

    def test_a_later_push_in_the_same_leg_does_not_restart_day_two(self):
        confirm = Bar("2026-10-30", 104.0, 104.8, 103.0, 104.2, 120_000)
        push = Bar("2026-10-31", 104.2, 107.5, 104.1, 107.3, 400_000)
        pushed = assess_trend_continuation(range_base() + [IGNITION, confirm, push])
        self.assertFalse(pushed["metrics"]["early_breakout"])
        follow = Bar("2026-11-01", 107.3, 107.9, 106.8, 107.5, 150_000)
        after = assess_trend_continuation(range_base() + [IGNITION, confirm, push, follow])
        self.assertFalse(after["metrics"]["early_breakout"])

    def test_day_two_hold_is_ready_with_stop_below_the_breakout(self):
        confirm = Bar("2026-10-30", 104.0, 104.8, 103.0, 104.2, 120_000)
        result = assess_trend_continuation(range_base() + [IGNITION, confirm])
        self.assertEqual(result["status"], "TREND_CONTINUATION_READY")
        self.assertEqual(result["entry"], 104.2)
        self.assertGreater(result["metrics"]["atr14"], 0)
        self.assertEqual(result["metrics"]["expected_holding_days"], 5)
        self.assertLess(result["stop"], 100.75)  # below the 20-session high it broke
        self.assertAlmostEqual(result["target"] - result["entry"], 2 * (result["entry"] - result["stop"]))

    def test_day_two_waits_for_the_opening_window_then_paces_volume(self):
        # 20% of a normal session's volume after 30 minutes is ahead of the usual 15% pace.
        confirm = Bar("2026-10-30", 104.0, 104.6, 103.4, 104.3, 20_000)
        early = assess_trend_continuation(range_base() + [IGNITION, confirm], session_minutes=20)
        self.assertEqual(early["status"], "IMPULSE_DETECTED")
        after_window = assess_trend_continuation(range_base() + [IGNITION, confirm], session_minutes=30)
        self.assertEqual(after_window["status"], "TREND_CONTINUATION_READY")
        self.assertGreaterEqual(after_window["metrics"]["day_two_volume_ratio"], 1.0)

    def test_failed_follow_through_is_not_an_early_breakout(self):
        failed = Bar("2026-10-30", 103.5, 103.6, 99.5, 100.5, 200_000)
        result = assess_trend_continuation(range_base() + [IGNITION, failed])
        self.assertFalse(result["metrics"]["early_breakout"])
        self.assertFalse(result["ready"])

    def test_day_two_runaway_is_not_chased(self):
        runaway = Bar("2026-10-30", 104.5, 106.8, 104.3, 106.5, 200_000)
        result = assess_trend_continuation(range_base() + [IGNITION, runaway])
        self.assertEqual(result["status"], "EXTENDED_RISK")
        self.assertFalse(result["ready"])

    def test_day_two_more_than_two_atr_above_ema10_is_not_chased(self):
        # The bar can hold the day-one close without exceeding the one-ATR
        # day-one chase check, while the whole launch is already too stretched
        # from short-term trend structure.
        extended_base = [
            Bar(f"2026-08-{index:02d}", 100, 101, 99, 100, 100_000)
            for index in range(60)
        ]
        ignition = Bar("2026-10-29", 100.0, 108.2, 99.8, 108.0, 300_000)
        confirm = Bar("2026-10-30", 108.0, 108.4, 107.2, 108.1, 120_000)
        result = assess_trend_continuation(extended_base + [ignition, confirm])
        self.assertEqual(result["status"], "EXTENDED_RISK")
        self.assertFalse(result["ready"])
        self.assertGreater(result["metrics"]["distance_ema10_atr"], 2.0)

    def test_day_two_weak_close_is_not_ready(self):
        weak_close = Bar("2026-10-30", 104.2, 105.0, 103.0, 103.6, 160_000)
        result = assess_trend_continuation(range_base() + [IGNITION, weak_close])
        self.assertEqual(result["status"], "CONTINUATION_WATCH")
        self.assertFalse(result["ready"])
        self.assertLess(result["metrics"]["day_two_close_location"], 0.5)
        self.assertTrue(any("lower half" in reason for reason in result["reasons"]))

    def test_day_two_requires_positive_relative_strength_when_benchmark_is_available(self):
        confirm = Bar("2026-10-30", 104.0, 104.8, 103.0, 104.2, 120_000)
        series = range_base() + [IGNITION, confirm]
        benchmark = [100 + index * 1.5 for index in range(len(series))]
        result = assess_trend_continuation(series, benchmark_closes=benchmark)
        self.assertEqual(result["status"], "CONTINUATION_WATCH")
        self.assertFalse(result["ready"])
        self.assertLess(result["metrics"]["relative_strength5_pct"], 0)
        self.assertTrue(any("relative strength" in reason for reason in result["reasons"]))

    def test_breakout_on_light_volume_is_ignored(self):
        quiet = Bar("2026-10-29", 100.2, 104.2, 100.0, 104.0, 120_000)
        result = assess_trend_continuation(range_base() + [quiet])
        self.assertFalse(result["metrics"]["early_breakout"])

    def test_session_clock(self):
        self.assertAlmostEqual(session_volume_share(60), 0.25)
        self.assertEqual(session_volume_share(400), 1.0)
        ten_fifteen = datetime(2026, 10, 30, 4, 45, tzinfo=timezone.utc)  # 10:15 IST
        self.assertAlmostEqual(india_session_minutes("2026-10-30", ten_fifteen), 60)
        self.assertIsNone(india_session_minutes("2026-10-29", ten_fifteen))
        self.assertIsNone(india_session_minutes("2026-10-30", datetime(2026, 10, 30, 10, 30, tzinfo=timezone.utc)))

    def test_muhurat_session_uses_exact_open_and_shortened_volume_clock(self):
        # 14:55 IST is 35 minutes into the 14:20-15:30 exceptional session.
        during = datetime(2026, 11, 8, 9, 25, tzinfo=timezone.utc)
        self.assertAlmostEqual(india_session_minutes("2026-11-08", during), 35)
        self.assertAlmostEqual(session_volume_share(35, 70), session_volume_share(187.5, 375))
        self.assertIsNone(india_session_minutes("2026-11-08", datetime(2026, 11, 8, 8, 45, tzinfo=timezone.utc)))
        self.assertIsNone(india_session_minutes("2026-11-08", datetime(2026, 11, 8, 10, 1, tzinfo=timezone.utc)))


STRONG = MarketContext(regime_positive=True, strength_rank=0.9, avg_traded_value=2e8)


def staircase_series(second_close=102.0, second_high=102.3):
    base = drifting_base(60, 95, 0.1)
    first = Bar("2026-10-28", 99.7, 100.9, 99.5, 100.7, 90_000)
    second = Bar("2026-10-29", 100.7, second_high, 100.6, second_close, 120_000)
    return base + [first, second]


class DayTwoStaircaseEntryTests(unittest.TestCase):
    def test_staircase_is_an_entry_in_a_rising_market_for_a_strong_liquid_stock(self):
        result = assess_trend_continuation(staircase_series(), context=STRONG)
        self.assertEqual(result["status"], "TREND_CONTINUATION_READY")
        self.assertTrue(result["ready"])
        self.assertEqual(result["metrics"]["setup"], "DAY_TWO_STAIRCASE")
        self.assertEqual(result["entry"], 102.0)
        self.assertLess(result["stop"], 99.5)  # below the first session's low
        self.assertAlmostEqual(result["target"], 102.0 + 2 * (102.0 - result["stop"]))

    def test_staircase_stays_watch_only_without_market_context(self):
        result = assess_trend_continuation(staircase_series())
        self.assertEqual(result["status"], "IMPULSE_DETECTED")
        self.assertFalse(result["ready"])
        self.assertIsNone(result["entry"])

    def test_each_gate_blocks_the_entry(self):
        for context, text in (
            (MarketContext(False, 0.9, 2e8), "broad market"),
            (MarketContext(True, 0.5, 2e8), "120-session strength"),
            (MarketContext(True, None, 2e8), "120-session strength"),
            (MarketContext(True, 0.9, 1e7), "traded value"),
        ):
            result = assess_trend_continuation(staircase_series(), context=context)
            self.assertFalse(result["ready"], text)
            self.assertTrue(any(text in reason for reason in result["reasons"]), text)

    def test_staircase_waits_for_the_opening_window(self):
        early = assess_trend_continuation(staircase_series(), session_minutes=20, context=STRONG)
        self.assertFalse(early["ready"])
        self.assertNotEqual(early["metrics"].get("setup"), "DAY_TWO_STAIRCASE")
        after_window = assess_trend_continuation(staircase_series(), session_minutes=30, context=STRONG)
        self.assertTrue(after_window["ready"])
        self.assertEqual(after_window["metrics"].get("setup"), "DAY_TWO_STAIRCASE")

    def test_falling_market_withholds_a_day_two_breakout(self):
        confirm = Bar("2026-10-30", 104.0, 104.8, 103.0, 104.2, 120_000)
        series = range_base() + [IGNITION, confirm]
        self.assertTrue(assess_trend_continuation(series, context=STRONG)["ready"])
        blocked = assess_trend_continuation(series, context=MarketContext(False, 0.9, 2e8))
        self.assertEqual(blocked["status"], "CONTINUATION_WATCH")
        self.assertFalse(blocked["ready"])


class ReversalAndPullbackTests(unittest.TestCase):
    def test_reversal_day_is_removed_from_the_list(self):
        history = [100 + index * 0.1 for index in range(27)] + [108, 116, 126]
        volumes = [100_000] * 27 + [250_000, 300_000, 350_000]
        reversal = Bar("2026-10-31", 126.0, 126.5, 120.0, 120.5, 300_000)
        self.assertEqual(assess_trend_continuation(bars(history, volumes))["status"], "EXTENDED_RISK")
        result = assess_trend_continuation(bars(history, volumes) + [reversal])
        self.assertEqual(result["status"], "NOT_QUALIFIED")
        self.assertTrue(result["metrics"]["reversed"])

    def test_pullback_entries_are_watch_only(self):
        from pipelines import trend_continuation as module
        history = [100 + index * 0.3 for index in range(21)] + [108, 110, 113, 111.5]
        volumes = [100_000] * 21 + [180_000, 190_000, 175_000, 160_000]
        series = bars(history, volumes)
        self.assertTrue(module._assess_pullback_continuation(series)["ready"])
        result = assess_trend_continuation(series, context=STRONG)
        self.assertFalse(result["ready"])
        self.assertIsNone(result["entry"])


class MarketContextTests(unittest.TestCase):
    @staticmethod
    def trend(start, step, volume=1_000_000, sessions=130):
        return [Bar(f"d{index:03d}", start + step * index, start + step * index + 1, start + step * index - 1,
                    start + step * index, volume) for index in range(sessions)]

    def test_regime_and_strength_rank(self):
        history = {"up": self.trend(100, 0.5), "flat": self.trend(100, 0.05), "thin": self.trend(100, 0.9, volume=10)}
        regime, contexts = build_market_contexts(history)
        self.assertTrue(regime)
        self.assertEqual(contexts["up"].strength_rank, 1.0)
        self.assertEqual(contexts["flat"].strength_rank, 0.5)
        self.assertIsNone(contexts["thin"].strength_rank)  # illiquid stocks are not ranked
        self.assertLess(contexts["thin"].avg_traded_value, 5e7)

    def test_falling_market_is_a_negative_regime_and_short_history_is_unknown(self):
        regime, _ = build_market_contexts({"a": self.trend(200, -0.5), "b": self.trend(300, -0.8)})
        self.assertFalse(regime)
        regime, _ = build_market_contexts({"a": self.trend(200, 0.5, sessions=30)})
        self.assertIsNone(regime)

    def test_live_session_is_left_out_of_the_regime(self):
        history = {"a": self.trend(100, 0.5), "b": self.trend(100, 0.4)}
        crash = {key: value[:-1] + [Bar("live", 1, 1, 1, 1, 1_000_000)] for key, value in history.items()}
        self.assertTrue(build_market_contexts(crash, live_date="live")[0])


class MidwayHistoryWindowTests(unittest.TestCase):
    def test_midway_history_window_covers_sma200_and_qualifies_stage2_impulse(self):
        from trend_continuation import (
            CORE_WINDOW_SESSIONS,
            DeliveryDay,
            DeliveryHistory,
            MIDWAY_HISTORY_SESSIONS,
        )

        # Must cover SMA200 + setup_age=4 + 1 live session bar.
        self.assertGreaterEqual(MIDWAY_HISTORY_SESSIONS, 205)
        self.assertEqual(CORE_WINDOW_SESSIONS, 80)

        # Build a 210-session Stage-2 uptrend with a quiet base (so RSI is below exhaustion)
        # ending in a decisive high-volume impulse bar.
        bars = []
        for i in range(209):
            base = 100.0 + min(i, 175) * 0.25 + (0.4 if i % 2 == 0 else -0.4)
            bars.append(Bar(f"2026-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}", base - 0.2, base + 0.5, base - 0.5, base, 1_000_000))
        prev_close = bars[-1].close
        impulse_date = "2026-12-07"
        impulse = Bar(impulse_date, prev_close, prev_close * 1.045, prev_close * 0.998, prev_close * 1.042, 3_500_000)
        bars.append(impulse)

        delivery = DeliveryHistory(
            by_date={impulse_date: DeliveryDay(deliv_pct=62.0, deliv_qty=2_100_000, turnover=prev_close * 3_500_000)},
            avg_deliv_qty_20d=500_000,
        )

        # With full 210-bar window, SMA200 is defined and STAGE2_IMPULSE qualifies.
        res_full = assess_trend_continuation(bars[-MIDWAY_HISTORY_SESSIONS:], delivery=delivery)
        self.assertEqual(res_full["metrics"].get("setup_variant"), "STAGE2_IMPULSE")

        # Regression guard: the old 80-bar slice made SMA200 None and prevented qualification.
        res_short = assess_trend_continuation(bars[-CORE_WINDOW_SESSIONS:], delivery=delivery)
        self.assertIsNone(res_short["metrics"].get("setup_variant"))


if __name__ == "__main__":
    unittest.main()

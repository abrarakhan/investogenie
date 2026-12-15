import os
import sys
import unittest
from datetime import date, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from train import Sample, active_features, build_walk_forward_folds, evaluate_walk_forward, roc_auc


class TrainWalkForwardTests(unittest.TestCase):
    def test_roc_auc_exact_and_handles_ties(self):
        self.assertAlmostEqual(roc_auc([0, 0, 1, 1], [0.1, 0.2, 0.8, 0.9]), 1.0)
        self.assertAlmostEqual(roc_auc([0, 0, 1, 1], [0.5, 0.5, 0.5, 0.5]), 0.5)
        self.assertIsNone(roc_auc([0, 0, 0], [0.1, 0.2, 0.3]))

    def test_walk_forward_folds_respect_purge_gap(self):
        days = [date(2026, 1, 1) + timedelta(days=i) for i in range(40)]
        folds = build_walk_forward_folds(days, n_folds=4, purge_sessions=3)
        self.assertGreaterEqual(len(folds), 3)
        for train_end, test_start, test_end in folds:
            self.assertLess(train_end, test_start)
            self.assertLessEqual(test_start, test_end)
            # At least 3 sessions strictly between train_end and test_start
            self.assertGreaterEqual((test_start - train_end).days, 4)

    def test_evaluate_walk_forward_learns_separable_signal(self):
        samples = []
        base_day = date(2026, 1, 1)
        for day_idx in range(36):
            d = base_day + timedelta(days=day_idx)
            for stock_idx in range(12):
                is_win = 1 if stock_idx >= 9 else 0
                # Strong synthetic feature (close_location & news_weighted_sentiment) vs noisy baseline strength_score
                cloc = 0.85 + stock_idx * 0.01 if is_win else 0.25 + stock_idx * 0.01
                sent = 0.7 if is_win else -0.4
                samples.append(
                    Sample(
                        asof_date=d,
                        asset_id=f"a-{stock_idx}",
                        candidate_status="EXECUTION_READY",
                        strength_score=50.0 + (stock_idx % 5),
                        target=is_win,
                        realized_return=0.08 if is_win else -0.04,
                        features={
                            "close_location": cloc,
                            "news_weighted_sentiment": sent,
                            "news_impact_count": 2.0,
                            "strength_score": 50.0 + (stock_idx % 5),
                        },
                    )
                )
        feats = active_features(samples)
        report = evaluate_walk_forward(samples, feats, n_folds=3, purge_sessions=2, l2=1.0)
        self.assertGreater(report["oos_ml_auc"], 0.9)
        self.assertGreater(report["oos_ml_auc"], report["oos_baseline_auc"])
        self.assertGreater(report["top_quartile_win_rate"], report["bottom_quartile_win_rate"])
        self.assertEqual(report["verdict"], "READY_FOR_SHADOW")
        self.assertIn("positive_move_2pct", report)
        self.assertGreater(report["positive_move_2pct"]["oos_ml_auc"], 0.9)
        self.assertIn("fade_reversal", report)

    def test_nse_microstructure_and_fade_reversal_model(self):
        from decimal import Decimal
        from collect_snapshots import compute_nse_microstructure_features
        from features import FeatureBar

        # Simulate UNOMINDA-style rally into overhead supply followed by 90% intraday give-back
        bars = [
            FeatureBar(Decimal("1400"), Decimal("1395"), Decimal("1410"), Decimal("1390"), Decimal("500000")),
            FeatureBar(Decimal("1405"), Decimal("1400"), Decimal("1415"), Decimal("1395"), Decimal("520000")),
            FeatureBar(Decimal("1410"), Decimal("1405"), Decimal("1420"), Decimal("1400"), Decimal("510000")),
            FeatureBar(Decimal("1415"), Decimal("1410"), Decimal("1425"), Decimal("1405"), Decimal("530000")),
            FeatureBar(Decimal("1420"), Decimal("1415"), Decimal("1430"), Decimal("1410"), Decimal("540000")),
            # Intraday spike to 1475.70 (> prior 5d high 1430), faded to close 1417.40
            FeatureBar(Decimal("1417.4"), Decimal("1445.0"), Decimal("1475.7"), Decimal("1411.0"), Decimal("1192971")),
        ]
        micro = compute_nse_microstructure_features(bars, Decimal("2.5"), 41.41, 49.50)
        self.assertEqual(micro["fade_sessions_10d"], 1)
        self.assertGreater(micro["upper_wick_ratio_5d"], 0.25)
        self.assertGreater(micro["high_to_close_fade_atr"], 1.5)
        self.assertAlmostEqual(micro["deliv_pct_vs_10d_avg"], -8.09, places=2)
        self.assertLess(micro["volume_weighted_close_loc_5d"], 0.45)

        # Verify fade_reversal walk-forward model learns separable MFE >= 2.5% -> negative close
        samples = []
        base_day = date(2026, 2, 1)
        for day_idx in range(36):
            d = base_day + timedelta(days=day_idx)
            for idx in range(10):
                is_fade = 1 if idx < 4 else 0
                samples.append(
                    Sample(
                        asof_date=d,
                        asset_id=f"f-{idx}",
                        candidate_status="EXECUTION_READY",
                        strength_score=60.0,
                        target=0 if is_fade else 1,
                        realized_return=-0.03 if is_fade else 0.05,
                        max_favorable_excursion=0.04 if is_fade else 0.06,
                        features={
                            "upper_wick_ratio_5d": 0.65 if is_fade else 0.12,
                            "deliv_pct_vs_10d_avg": -10.0 if is_fade else 6.0,
                            "strength_score": 60.0,
                        },
                    )
                )
        feats = active_features(samples)
        report = evaluate_walk_forward(samples, feats, n_folds=3, purge_sessions=2, l2=1.0)
        self.assertGreater(report["fade_reversal"]["oos_ml_auc"], 0.9)
        self.assertGreater(report["fade_reversal"]["fade_rate"], 0.3)


if __name__ == "__main__":
    unittest.main()

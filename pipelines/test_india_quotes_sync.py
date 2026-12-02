import unittest
from datetime import date

from india_quotes_sync import load_assets, post_close_coverage_ok


class _Cursor:
    def __init__(self) -> None:
        self.sql = ""

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def execute(self, sql, _params) -> None:
        self.sql = sql
        self.params = _params

    def fetchall(self):
        return []


class _Connection:
    def __init__(self) -> None:
        self.last_cursor = _Cursor()

    def cursor(self):
        return self.last_cursor


class IndiaQuotePriorityTests(unittest.TestCase):
    def test_candidate_targets_survive_weekends_and_holiday_gaps(self) -> None:
        connection = _Connection()

        load_assets(connection, "NSE", None, priority_only=True)

        self.assertEqual(connection.last_cursor.sql.count("interval '7 days'"), 2)
        self.assertNotIn("interval '1 day'", connection.last_cursor.sql)

    def test_same_session_breeze_quotes_are_not_selected_for_fallback_overwrite(self) -> None:
        connection = _Connection()

        load_assets(connection, "NSE", None, priority_only=True)

        self.assertIn("coalesce(q.source, '')='BREEZE_LIVE'", connection.last_cursor.sql)
        self.assertIn("Asia/Kolkata", connection.last_cursor.sql)
        self.assertNotIn("q.updated_at >= now() - interval '20 minutes'", connection.last_cursor.sql)


    def test_post_close_includes_breeze_and_reads_previous_session_close(self) -> None:
        connection = _Connection()
        session = date(2026, 12, 1)
        load_assets(connection, "NSE", None, priority_only=True, include_breeze=True, before_session=session)

        self.assertIn("and (%s or not (", connection.last_cursor.sql)
        self.assertIn("o.date < %s::date", connection.last_cursor.sql)
        self.assertEqual(connection.last_cursor.params, [session, session, "NSE", True, "NSE", True])

    def test_post_close_coverage_ok_allows_small_bse_tail_when_nse_and_overall_pass(self) -> None:
        self.assertTrue(post_close_coverage_ok([("NSE", 950, 1000), ("BSE", 35, 50)]))
        self.assertFalse(post_close_coverage_ok([("NSE", 750, 1000), ("BSE", 50, 50)]))
        self.assertFalse(post_close_coverage_ok([("BSE", 35, 50)]))
        self.assertFalse(post_close_coverage_ok([]))


if __name__ == "__main__":
    unittest.main()

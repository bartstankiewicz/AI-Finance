import os
import sys
import unittest
from datetime import date, datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "app"))

from scheduling.market_hours import US_EQUITY, nyse_holidays, session_for  # noqa: E402
from scheduling.polling_scheduler import FinnhubScheduler  # noqa: E402


def utc(*args):
    return datetime(*args, tzinfo=timezone.utc)


class MarketSessionTest(unittest.TestCase):
    def test_us_session_in_summer_and_winter_time(self):
        self.assertTrue(US_EQUITY.is_open(utc(2026, 7, 15, 13, 30)))    # 09:30 EDT
        self.assertFalse(US_EQUITY.is_open(utc(2026, 7, 15, 13, 29)))
        self.assertFalse(US_EQUITY.is_open(utc(2026, 7, 15, 20, 0)))    # 16:00 EDT
        self.assertTrue(US_EQUITY.is_open(utc(2026, 12, 15, 14, 30)))   # 09:30 EST
        self.assertFalse(US_EQUITY.is_open(utc(2026, 12, 15, 14, 29)))

    def test_weekend_is_closed(self):
        self.assertFalse(US_EQUITY.is_open(utc(2026, 12, 19, 16, 0)))   # Saturday

    def test_last_close_skips_weekend(self):
        self.assertEqual(US_EQUITY.last_close(utc(2026, 12, 21, 12, 0)), utc(2026, 12, 18, 21, 0))  # Monday morning
        self.assertEqual(US_EQUITY.last_close(utc(2026, 12, 15, 22, 0)), utc(2026, 12, 15, 21, 0))

    def test_seconds_to_close(self):
        self.assertEqual(US_EQUITY.seconds_to_close(utc(2026, 12, 15, 20, 0)), 3600)
        self.assertEqual(US_EQUITY.seconds_to_close(utc(2026, 12, 15, 22, 0)), 0)

    def test_session_for(self):
        self.assertIs(session_for("EQUITY", "AAPL"), US_EQUITY)
        self.assertIs(session_for("FUTURES", "BRK.B"), US_EQUITY)
        self.assertIs(session_for("EQUITY", "BMW.DEX"), US_EQUITY)
        self.assertIsNone(session_for("FX", "EUR/USD"))

    def test_nyse_holidays_2026(self):
        self.assertEqual(nyse_holidays(2026), {
            date(2026, 1, 1), date(2026, 1, 19), date(2026, 2, 16), date(2026, 4, 3), date(2026, 5, 25),
            date(2026, 6, 19), date(2026, 7, 3), date(2026, 9, 7), date(2026, 11, 26), date(2026, 12, 25)})

    def test_nyse_holidays_observed_on_weekends(self):
        holidays = nyse_holidays(2027)
        self.assertIn(date(2027, 6, 18), holidays)    # Juneteenth on Saturday -> Friday
        self.assertIn(date(2027, 7, 5), holidays)     # July 4 on Sunday -> Monday
        self.assertIn(date(2027, 12, 24), holidays)   # Christmas on Saturday -> Friday
        self.assertNotIn(date(2021, 12, 31), nyse_holidays(2021))  # New Year 2022 on Saturday: not observed on Friday
        self.assertIn(date(2022, 12, 26), nyse_holidays(2022))

    def test_holiday_is_closed_and_last_close_skips_it(self):
        self.assertFalse(US_EQUITY.is_open(utc(2026, 12, 25, 16, 0)))
        self.assertEqual(US_EQUITY.last_close(utc(2026, 12, 28, 12, 0)), utc(2026, 12, 24, 21, 0))


class SchedulerSessionTest(unittest.TestCase):
    def setUp(self):
        self.scheduler = FinnhubScheduler(on_tick=lambda tick: None)

    def test_equity_due_only_while_open_or_once_after_close(self):
        key = ("EQUITY", "SPY")
        open_now, closed_now = utc(2026, 12, 15, 15, 0), utc(2026, 12, 15, 22, 0)
        self.assertTrue(self.scheduler._is_due(key, 0.0, open_now))
        self.assertTrue(self.scheduler._is_due(key, 0.0, closed_now))      # never polled: closing quote
        self.scheduler._polled_at[key] = utc(2026, 12, 15, 21, 5)
        self.assertFalse(self.scheduler._is_due(key, 0.0, closed_now))
        self.assertTrue(self.scheduler._is_due(key, 0.0, utc(2026, 12, 16, 15, 0)))

    def test_budget_horizon_is_session_close(self):
        left = self.scheduler._seconds_left([("EQUITY", "SPY")])
        self.assertGreaterEqual(left, 0)
        self.assertLessEqual(left, 6.5 * 3600)

    def test_status_marks_closed_session_symbols(self):
        self.scheduler.replace_subscribers("WATCHLIST", {("EQUITY", "SPY"): 1})
        self.scheduler._apply_pending()
        self.scheduler._publish_status()
        status = self.scheduler.status
        self.assertNotIn("session_symbols", status)
        self.assertEqual(status["market_closed"] == ["EQUITY:SPY"], not US_EQUITY.is_open(datetime.now(timezone.utc)))
        self.assertEqual("EQUITY" in status["closed_asset_classes"], not US_EQUITY.is_open(datetime.now(timezone.utc)))


if __name__ == "__main__":
    unittest.main()

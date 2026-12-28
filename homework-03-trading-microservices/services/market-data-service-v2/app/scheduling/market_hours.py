from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from functools import lru_cache
from zoneinfo import ZoneInfo

# Quotes of these classes come from the underlying stock/ETF; all of them follow the US session
SESSION_ASSET_CLASSES = frozenset({"EQUITY", "FUTURES", "EUROPEAN_OPTION"})


def _nth_weekday(year, month, weekday, n):
    """n-th (1-based) or last (n = -1) given weekday (Mon = 0) of the month"""
    if n > 0:
        first = date(year, month, 1)
        return first + timedelta(days=(weekday - first.weekday()) % 7 + 7 * (n - 1))
    last = date(year + (month == 12), month % 12 + 1, 1) - timedelta(days=1)
    return last - timedelta(days=(last.weekday() - weekday) % 7)


def _easter(year):
    """Gregorian Easter Sunday (anonymous algorithm)"""
    a, b, c = year % 19, year // 100, year % 100
    d, e = divmod(b, 4)
    g = (8 * b + 13) // 25
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    shift = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 19 * shift) // 433
    month, day = divmod(h + shift - 7 * m + 114, 31)
    return date(year, month, day + 1)


def _observed(day):
    """Holiday on Saturday is observed on Friday, on Sunday on Monday"""
    if day.weekday() == 5:
        return day - timedelta(days=1)
    if day.weekday() == 6:
        return day + timedelta(days=1)
    return day


@lru_cache(maxsize=None)
def nyse_holidays(year):
    """Days NYSE/Nasdaq are closed all day (early 13:00 closes are not modelled)"""
    holidays = {
        _nth_weekday(year, 1, 0, 3),               # Martin Luther King Jr. Day
        _nth_weekday(year, 2, 0, 3),               # Washington's Birthday
        _easter(year) - timedelta(days=2),         # Good Friday
        _nth_weekday(year, 5, 0, -1),              # Memorial Day
        _observed(date(year, 7, 4)),               # Independence Day
        _nth_weekday(year, 9, 0, 1),               # Labor Day
        _nth_weekday(year, 11, 3, 4),              # Thanksgiving
        _observed(date(year, 12, 25)),             # Christmas
    }
    if year >= 2022:
        holidays.add(_observed(date(year, 6, 19)))  # Juneteenth
    if date(year, 1, 1).weekday() != 5:             # New Year's Day on Saturday is not observed on Friday
        holidays.add(_observed(date(year, 1, 1)))
    return holidays


@dataclass(frozen=True)
class MarketSession:
    """Regular trading hours, Monday-Friday except NYSE holidays, in the exchange's local time"""
    name: str
    timezone_name: str
    opens: time
    closes: time

    def _zone(self):
        return ZoneInfo(self.timezone_name)

    @staticmethod
    def _is_trading_day(day):
        return day.weekday() < 5 and day not in nyse_holidays(day.year)

    def is_open(self, now):
        local = now.astimezone(self._zone())
        return self._is_trading_day(local.date()) and self.opens <= local.time() < self.closes

    def last_close(self, now):
        """Most recent closing time at or before now (UTC)"""
        zone = self._zone()
        local = now.astimezone(zone)
        for days_back in range(12):
            day = local.date() - timedelta(days=days_back)
            if not self._is_trading_day(day):
                continue
            close = datetime.combine(day, self.closes, tzinfo=zone)
            if close <= local:
                return close.astimezone(timezone.utc)

    def seconds_to_close(self, now):
        """0 when the session is closed"""
        if not self.is_open(now):
            return 0.0
        zone = self._zone()
        close = datetime.combine(now.astimezone(zone).date(), self.closes, tzinfo=zone)
        return (close - now).total_seconds()


US_EQUITY = MarketSession("NYSE/Nasdaq", "America/New_York", time(9, 30), time(16, 0))


def session_for(asset_class, symbol):
    """US session for equity-based instruments; None = no session (24h feed or daily reference rate)"""
    return US_EQUITY if asset_class in SESSION_ASSET_CLASSES else None

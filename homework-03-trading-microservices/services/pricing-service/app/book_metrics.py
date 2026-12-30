"""Rolling alpha / beta of each book against the benchmark index (book level, not per trade)"""
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
import threading

import structlog

from config import HISTORY_ROUND_WINDOW

# Relative tolerance below which the benchmark variance is treated as zero (float rounding of running sums)
ZERO_VARIANCE_TOLERANCE = 1e-12


def calculate_return(initial_value, current_value):
    return current_value / initial_value - 1


def book_returns(previous_trades, current_trades):
    """Per book return over one interval; trades are {trade_id: (book_id, unrealized_pnl, |fair_value|)}.
    Single pass: per book start value and PnL change of trades present in both snapshots"""
    start_value, pnl_change = defaultdict(float), defaultdict(float)
    for trade_id, (book_id, unrealized_pnl, _) in current_trades.items():
        previous = previous_trades.get(trade_id)
        if previous is None:
            continue
        _, previous_pnl, previous_value = previous
        start_value[book_id] += previous_value
        pnl_change[book_id] += unrealized_pnl - previous_pnl
    return {
        book_id: calculate_return(value, value + pnl_change[book_id])
        for book_id, value in start_value.items()
        if value > 0
    }


def historical_observations(ticks, valuations, round_window):
    """Replays stored history like the live cycle: trade state is merged over cycles, so a trade keeps its last
    valuation until the next one (no valuation at a tick = unchanged, not missing).
    ticks: ascending [(received_at, spot)]; valuations: iterable ascending by time of
    (valuation_time, trade_id, book_id, unrealized_pnl, fair_value, valuation_status).
    State at a tick = valuations up to `round_window` after it (the cycle that saw the tick); SETTLED drops the trade.
    Trades enter at their first valuation from the first tick on, so ones never valued in that span are ignored.
    Yields (book_id, book_return, benchmark_return, observed_at ISO), oldest first"""
    valuations = iter(valuations)
    pending = next(valuations, None)
    state, previous = {}, None
    for index, (received_at, spot) in enumerate(ticks):
        cutoff = received_at + round_window
        while pending is not None and pending[0] < cutoff:
            _, trade_id, book_id, unrealized_pnl, fair_value, status = pending
            if status == "SETTLED":
                state.pop(trade_id, None)
            else:
                state[trade_id] = (book_id, unrealized_pnl, abs(fair_value))
            pending = next(valuations, None)
        current = dict(state)
        if previous is not None:
            benchmark_return = calculate_return(ticks[index - 1][1], spot)
            observed_at = received_at.isoformat()
            for book_id, book_return in book_returns(previous, current).items():
                yield book_id, book_return, benchmark_return, observed_at
        previous = current


class RollingAlphaBeta:
    """Last `window` (book_return, benchmark_return) pairs with running sums: O(1) per observation and per read"""

    def __init__(self, window):
        self.window = window
        self.pairs = deque()
        self.sum_book = self.sum_benchmark = self.sum_cross = self.sum_benchmark_sq = 0.0
        self.updated_at = None

    def add(self, book_return, benchmark_return, updated_at):
        if len(self.pairs) == self.window:
            self._accumulate(*self.pairs.popleft(), sign=-1.0)
        self.pairs.append((book_return, benchmark_return))
        self._accumulate(book_return, benchmark_return, sign=1.0)
        self.updated_at = updated_at

    def _accumulate(self, book_return, benchmark_return, sign):
        self.sum_book += sign * book_return
        self.sum_benchmark += sign * benchmark_return
        self.sum_cross += sign * book_return * benchmark_return
        self.sum_benchmark_sq += sign * benchmark_return * benchmark_return

    def alpha_beta(self):
        """beta = cov(book, benchmark) / var(benchmark), alpha = mean(book) - beta * mean(benchmark); None until the window is full"""
        n = len(self.pairs)
        if n < self.window or n < 2:
            return None, None
        mean_book = self.sum_book / n
        mean_benchmark = self.sum_benchmark / n
        benchmark_variance = (self.sum_benchmark_sq - n * mean_benchmark * mean_benchmark) / (n - 1)
        if benchmark_variance <= ZERO_VARIANCE_TOLERANCE * (self.sum_benchmark_sq / n):
            return None, None
        covariance = (self.sum_cross - n * mean_book * mean_benchmark) / (n - 1)
        beta = covariance / benchmark_variance
        return mean_book - beta * mean_benchmark, beta


class BookMetrics:
    """One observation per new benchmark tick: (book return, benchmark return) over the same interval.
    Book return = calculate_return(V_start, V_end) with V_start = sum |fair_value| at the start and
    V_end = V_start + unrealized PnL change, both only over trades valued at both ends,
    so trades opened or closed in between are not counted as performance.
    """

    def __init__(self, valuation_engine, benchmark_symbol, window, benchmark_source):
        self.log = structlog.get_logger()
        self.valuation_engine = valuation_engine
        self.benchmark_symbol = benchmark_symbol
        self.benchmark_source = benchmark_source
        self.window = window
        self._lock = threading.Lock()
        self._books = {}
        self._trades = {}  # latest (book_id, unrealized_pnl, |fair_value|) per active trade, merged over cycles
        self._previous_trades = {}
        self._previous_benchmark = None

    def update(self, valuations, active_trade_ids):
        """Called once per valuation cycle: valuations = those produced in the cycle (only trades with new market data),
        active_trade_ids = every active trade with market data (other trades are dropped from the state)"""
        for valuation in valuations:
            self._trades[valuation["trade_id"]] = (valuation["book_id"], valuation["unrealized_pnl"], abs(valuation["fair_value"]))
        for trade_id in self._trades.keys() - active_trade_ids:
            del self._trades[trade_id]
        benchmark = self.valuation_engine.get_current_tick(self.benchmark_symbol, self.benchmark_source)
        if not benchmark or not benchmark.get("spot"):
            self.log.warning("missing_benchmark", symbol=self.benchmark_symbol, source=self.benchmark_source)
            return
        previous_benchmark = self._previous_benchmark
        if previous_benchmark and benchmark["event_id"] == previous_benchmark["event_id"]:
            return
        current = dict(self._trades)
        if previous_benchmark:
            benchmark_return = calculate_return(previous_benchmark["spot"], benchmark["spot"])
            book_returns_by_book = book_returns(self._previous_trades, current)
            now = datetime.now(timezone.utc).isoformat()
            with self._lock:
                for book_id, book_return in book_returns_by_book.items():
                    book = self._books.get(book_id)
                    if book is None:
                        book = self._books[book_id] = RollingAlphaBeta(self.window)
                    book.add(book_return, benchmark_return, now)
        self._previous_trades = current
        self._previous_benchmark = benchmark

    def backfill(self, before):
        """Fills the windows from stored benchmark ticks and valuations older than `before` (service start),
        so alpha / beta don't wait for a full window of live observations. Live observations are appended after it."""
        ticks = self.valuation_engine.get_benchmark_history(self.benchmark_symbol, self.benchmark_source, before, self.window + 1)
        if len(ticks) < 2:
            return
        valuations = self.valuation_engine.get_valuation_history(ticks[0][0], before)
        history = {}
        for book_id, book_return, benchmark_return, observed_at in historical_observations(ticks, valuations, timedelta(seconds=HISTORY_ROUND_WINDOW)):
            book = history.get(book_id)
            if book is None:
                book = history[book_id] = RollingAlphaBeta(self.window)
            book.add(book_return, benchmark_return, observed_at)
        with self._lock:
            for book_id, book in history.items():
                live = self._books.get(book_id)
                if live:
                    for book_return, benchmark_return in live.pairs:
                        book.add(book_return, benchmark_return, live.updated_at)
                self._books[book_id] = book
        self.log.info("book_metrics_backfilled", books=len(history), ticks=len(ticks))

    def alpha_beta_by_book(self):
        with self._lock:
            return {book_id: book.alpha_beta() for book_id, book in self._books.items()}

    def snapshot(self):
        with self._lock:
            metrics = [(book_id, *book.alpha_beta(), len(book.pairs), book.updated_at) for book_id, book in self._books.items()]
        return {
            "benchmark_symbol": self.benchmark_symbol,
            "book_metrics": [
                {"book_id": book_id, "alpha": alpha, "beta": beta, "observations": observations, "updated_at": updated_at}
                for book_id, alpha, beta, observations, updated_at in metrics
            ],
        }

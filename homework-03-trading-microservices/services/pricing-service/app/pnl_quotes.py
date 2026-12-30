"""PnL valuation models - one PnLService subclass per trade asset class.

PnLService holds the flow shared by every asset class (reading trades and ticks, PnL,
building the valuation event, one-time realized PnL of closed trades).
A subclass sets asset_class and implements quote(): the pricing model of its asset class.
Hooks market_data_key / get_market_data / unrealized_pnl let a model price from data other than a tick (IRS: curve).
"""
from abc import ABC, abstractmethod
import bisect
from datetime import datetime, timezone
import math
from typing import NamedTuple

import structlog
from sqlalchemy.exc import SQLAlchemyError

from config import DEFAULT_MARKET_DATA_SOURCE, FUTURES_RISK_FREE_RATE, OPTION_DIVIDEND_YIELD, OPTION_VOLATILITY


class Quote(NamedTuple):
    """Pricing model result: fair value of the position and the price its unrealized PnL is measured against"""
    fair_value: float
    reference_price: float


class SwapQuote(NamedTuple):
    """IRS model result: Quote fields + leg PVs, par rate and curves added to the valuation event"""
    fair_value: float
    reference_price: float
    details: dict


class SkipFailedValuation:
    """Guards one trade's valuation: ValueError (bad data) is logged as a warning and suppressed,
    any other Exception is logged as an error and propagates"""

    def __init__(self, log, asset_class, trade_id):
        self.log = log
        self.asset_class = asset_class
        self.trade_id = trade_id

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        if exc_type is None:
            return False
        if issubclass(exc_type, ValueError):
            self.log.warning("valuation_skipped", asset_class=self.asset_class, trade_id=self.trade_id, exc_info=exc_value)
            return True
        if issubclass(exc_type, Exception):
            self.log.error("valuation_failed", asset_class=self.asset_class, trade_id=self.trade_id, exc_info=exc_value)
        return False


class PnLService(ABC):
    asset_class = None
    multiplier = 1.0

    def __init__(self, valuation_engine):
        self.log = structlog.get_logger()
        self.valuation_engine = valuation_engine
        self._valued_on = {}  # trade_id -> market data of its last valuation

    @abstractmethod
    def quote(self, market_data, trade):
        """Price one trade from its current market data (tick by default); returns Quote"""
        pass

    def market_data_key(self, trade):
        return self.trade_source(trade), trade["symbol"]

    def get_market_data(self, key):
        source, symbol = key
        return self.valuation_engine.get_current_tick(symbol, source)

    @staticmethod
    def trade_source(trade):
        """Ticks must come from the source the trade was opened on"""
        return trade.get("market_data_source") or DEFAULT_MARKET_DATA_SOURCE

    def unrealized_pnl(self, trade, quote):
        return self.calculate_pnl(trade, quote.reference_price)

    def calculate_active(self):
        """Unrealized PnL of active trades whose market data changed since their last valuation (new trades always);
        returns a list so the work runs in the (executor) thread calling it"""
        return list(self.iter_active())

    def active_trade_ids(self):
        """Active trades that have market data, i.e. those the last calculate_active could value"""
        return set(self._valued_on)

    def calculate_closed(self, alpha_beta_by_book=None):
        """One-time realized PnL of closed, unsettled trades; each valuation is stored and settled right away.
        alpha_beta_by_book: book_id -> (alpha, beta) stored with the final valuation.
        """
        alpha_beta_by_book = alpha_beta_by_book or {}
        results = []
        for data in self.iter_closed():
            data["valuation_status"] = "SETTLED"
            data["alpha"], data["beta"] = alpha_beta_by_book.get(data["book_id"], (None, None))
            try:
                self.valuation_engine.settle_trade(data)
            except SQLAlchemyError:
                self.log.exception("settle_trade_failed", trade_id=data["trade_id"])
                continue
            results.append(data)
        return results

    def iter_active(self):
        trades = self.valuation_engine.get_active_trades(self.asset_class)
        for trade, market_data in self._with_changed_market_data(trades):
            with self._skip_failed_valuation(trade):
                quote = self.quote(market_data, trade)
                yield self._valuation(trade, quote.fair_value, unrealized_pnl=self.unrealized_pnl(trade, quote))

    def iter_closed(self):
        """Closed trades settle at their close_price; without one (manual close) at the current model price"""
        without_close_price = []
        for trade in self.valuation_engine.get_closed_trades(self.asset_class):
            close_price = trade["close_price"]
            if close_price is None:
                without_close_price.append(trade)
                continue
            realized_pnl = self.calculate_pnl(trade, close_price)
            yield self._valuation(trade, close_price * trade["quantity"], realized_pnl=realized_pnl)
        yield from self._closed_at_market(without_close_price)

    def _closed_at_market(self, trades):
        """Realized PnL at the current model price (the one unrealized PnL was measured against);
        trades without market data stay unsettled and are retried next cycle"""
        for trade, market_data in self._with_market_data(trades):
            with self._skip_failed_valuation(trade):
                quote = self.quote(market_data, trade)
                realized_pnl = self.calculate_pnl(trade, quote.reference_price)
                yield self._valuation(trade, quote.fair_value, realized_pnl=realized_pnl)

    def trade_multiplier(self, trade):
        return self.multiplier

    def calculate_pnl(self, trade, reference_price):
        """PnL between a reference price and the trade price (unrealized: market price, realized: close_price)"""
        multiplier = self.trade_multiplier(trade)
        if trade["side"] == "BUY":
            pnl = (reference_price - trade["trade_price"]) * trade["quantity"] * multiplier
        else:
            pnl = (trade["trade_price"] - reference_price) * trade["quantity"] * multiplier
        return round(pnl, 2)

    @staticmethod
    def interpolate_rate(curve_points, target_tenor):
        """Linear interpolation over points sorted by tenor_years; None outside the curve range"""
        previous_point = None
        for point in curve_points:
            if point["tenor_years"] == target_tenor:
                return point["rate"]
            if point["tenor_years"] > target_tenor:
                if previous_point is None:
                    return None
                x1, y1 = previous_point["tenor_years"], previous_point["rate"]
                x2, y2 = point["tenor_years"], point["rate"]
                weight = (target_tenor - x1) / (x2 - x1)
                return y1 + weight * (y2 - y1)
            previous_point = point
        return None

    @staticmethod
    def tenor_to_years(tenor):
        """'3M' -> 0.25, '10Y' -> 10.0"""
        units = {"D": 1 / 365, "W": 1 / 52, "M": 1 / 12, "Y": 1.0}
        return float(tenor[:-1]) * units[tenor[-1].upper()]

    @staticmethod
    def curve_points(curve):
        """Curve event (year_fractions, rates) -> points for interpolate_rate"""
        return [{"tenor_years": tenor, "rate": rate} for tenor, rate in zip(curve["year_fractions"], curve["rates"])]

    def _with_market_data(self, trades):
        """Trades paired with their market data; each key is read once per cycle, trades without data are skipped"""
        market_data = {}
        for trade in trades:
            key = self.market_data_key(trade)
            if key not in market_data:
                market_data[key] = self.get_market_data(key)
                if market_data[key] is None:
                    self.log.warning("missing_market_data", asset_class=self.asset_class, key=key)
            if market_data[key] is not None:
                yield trade, market_data[key]

    def _with_changed_market_data(self, trades):
        """_with_market_data minus trades whose data equals the data of their last valuation.
        Runs to the end (the state is replaced afterwards), so it is meant for list()/full iteration."""
        valued_on = {}
        same_data = {}  # (id(previous), id(current)) -> equal?; trades of one key share both objects
        for trade, market_data in self._with_market_data(trades):
            trade_id = trade["trade_id"]
            valued_on[trade_id] = market_data
            previous = self._valued_on.get(trade_id)
            if previous is not None:
                pair = (id(previous), id(market_data))
                if pair not in same_data:
                    same_data[pair] = previous == market_data
                if same_data[pair]:
                    continue
            yield trade, market_data
        self._valued_on = valued_on

    def _skip_failed_valuation(self, trade):
        return SkipFailedValuation(self.log, self.asset_class, trade["trade_id"])

    def _valuation(self, trade, fair_value, unrealized_pnl=0.0, realized_pnl=0.0):
        """Valuation event - contract with blotter-service and frontend, keep field names"""
        return {
            "event_type": "valuation_update",
            "trade_id": trade["trade_id"],
            "book_id": trade["book_id"],
            "asset_class": self.asset_class,
            "symbol": trade["symbol"],
            "fair_value": round(fair_value, 2),
            "unrealized_pnl": unrealized_pnl,
            "realized_pnl": realized_pnl,
            "total_pnl": unrealized_pnl + realized_pnl,
            "currency": trade["trade_currency"],
            "market_data_source": self.trade_source(trade),
            "valuation_status": "LIVE",
            "created_at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        }


class EquityPnLService(PnLService):
    asset_class = "EQUITY"

    def quote(self, tick, trade):
        price = tick.get("mid") or tick.get("last")
        fair_value = price * trade["quantity"]
        return Quote(fair_value, price)


class FixedIncomePnLService(PnLService):
    asset_class = "BOND"
    BOND_CURVES = {
        ("ECB", "EUR"): "EUR_YIELD",
        ("FRED", "USD"): "USD_TREASURY",
    }

    def market_data_key(self, trade):
        source = self.trade_source(trade)
        if (source, trade["trade_currency"]) in self.BOND_CURVES:
            return source, trade["trade_currency"]
        return source, trade["symbol"]

    def get_market_data(self, key):
        if key in self.BOND_CURVES:
            points = self.valuation_engine.get_curve_points(self.BOND_CURVES[key])
            return {"curve_points": points} if points else None
        return super().get_market_data(key)

    def quote(self, market_data, trade):
        coupon_rate = trade.get("coupon_rate")
        maturity_years = trade.get("maturity_years")
        face_value = trade.get("face_value")
        if coupon_rate is None or maturity_years is None or face_value is None:
            raise ValueError("Bond trade missing coupon_rate, maturity_years or face_value")
        years = int(round(maturity_years))
        if years <= 0:
            raise ValueError(f"Invalid bond maturity_years: {maturity_years!r}")
        payments_per_year = int(round(trade.get("payments_per_year") or 1))
        if payments_per_year <= 0:
            raise ValueError(f"Invalid bond payments_per_year: {trade.get('payments_per_year')!r}")
        total_periods = years * payments_per_year

        if "curve_points" in market_data:
            points = sorted(
                ({"tenor_years": self.tenor_to_years(tenor), "rate": point.get("rate")}
                 for tenor, point in market_data["curve_points"].items() if point.get("rate") is not None),
                key=lambda p: p["tenor_years"],
            )
            yield_rates = [self.bond_curve_rate(points, period / payments_per_year)
                           for period in range(1, total_periods + 1)]
            if None in yield_rates:
                raise ValueError("No yield curve points available for bond valuation")
        else:
            yield_rates = [market_data.get("yield")] * total_periods

        pv = self.calculate_pv(face_value, coupon_rate, yield_rates, payments_per_year)
        return Quote(pv * trade["quantity"], pv)

    @staticmethod
    def bond_curve_rate(curve_points, target_tenor):
        """Curve yield at target_tenor: exact, linearly interpolated, or flat-extrapolated at curve ends"""
        if not curve_points:
            return None
        if target_tenor <= curve_points[0]["tenor_years"]:
            return curve_points[0]["rate"]
        if target_tenor >= curve_points[-1]["tenor_years"]:
            return curve_points[-1]["rate"]
        for point in curve_points:
            if math.isclose(point["tenor_years"], target_tenor, abs_tol=1e-9):
                return point["rate"]
        return PnLService.interpolate_rate(curve_points, target_tenor)

    @staticmethod
    def calculate_pv(face_value, coupon_rate, yield_rates, payments_per_year=1):
        """PV of periodic coupons plus face value at maturity; yield_rates[k-1] discounts period k at t = k / freq"""
        period_coupon = face_value * coupon_rate / payments_per_year
        total_periods = len(yield_rates)
        pv = 0.0
        for period, yield_rate in enumerate(yield_rates, start=1):
            cash_flow = period_coupon
            if period == total_periods:
                cash_flow += face_value
            pv += cash_flow / (1 + yield_rate) ** (period / payments_per_year)
        return pv


class ForexPnLService(PnLService):
    """FX forward valuation using official 1D short rates instead of tick rate fields.
    For a currency pair 'BASE/QUOTE' (e.g. 'EUR/USD'), BASE is the foreign currency and QUOTE is the domestic currency.
    """
    asset_class = "FX"
    time_years = 0.5
    rate_tenor = "1D"
    SHORT_RATES = {
        "EUR": "EUR_ESTR",
        "USD": "USD_SOFR",
        "PLN": "PLN_REFERENCE_RATE",
    }

    def get_market_data(self, key):
        source, symbol = key
        tick = self.valuation_engine.get_current_tick(symbol, source)
        if not tick:
            return None
        pair = self.parse_currency_pair(symbol)
        if pair is None:
            self.log.warning("invalid_fx_symbol", symbol=symbol)
            return None
        foreign_currency, domestic_currency = pair
        domestic_rate = self.short_rate(domestic_currency)
        foreign_rate = self.short_rate(foreign_currency)
        if domestic_rate is None or foreign_rate is None:
            return None
        return {
            "tick": tick,
            "domestic_rate": domestic_rate,
            "foreign_rate": foreign_rate,
        }

    def quote(self, market_data, trade):
        spot = market_data["tick"].get("spot")
        forward = self.calculate_fx_forward(
            spot, market_data["domestic_rate"], market_data["foreign_rate"], self.time_years
        )
        return Quote(forward * trade["quantity"], spot)

    def short_rate(self, currency):
        """Read official 1D short rate for a currency from CURVE_POINT cache"""
        curve_name = self.SHORT_RATES.get(currency)
        if not curve_name:
            return None
        points = self.valuation_engine.get_curve_points(curve_name)
        if not points:
            return None
        point = points.get(self.rate_tenor)
        return point.get("rate") if point else None

    @staticmethod
    def parse_currency_pair(symbol):
        """'BASE/QUOTE' -> (foreign_currency, domestic_currency), or None if not a slash-separated pair"""
        if not isinstance(symbol, str):
            return None
        parts = symbol.split("/")
        if len(parts) != 2:
            return None
        foreign, domestic = parts[0].strip().upper(), parts[1].strip().upper()
        if not foreign or not domestic:
            return None
        return foreign, domestic

    @staticmethod
    def calculate_fx_forward(spot, domestic_rate, foreign_rate, time_years):
        """Forward rate of a currency pair"""
        return spot * (1 + domestic_rate * time_years) / (1 + foreign_rate * time_years)


class CommodityPnLService(PnLService):
    asset_class = "COMMODITY"

    def quote(self, tick, trade):
        spot = tick.get("spot")
        fair_value = spot * trade["quantity"]
        return Quote(fair_value, spot)


class FuturesPnLService(PnLService):
    """Equity futures, cost of carry: F = S * (1 + (r - q) * T); storage cost and convenience yield are 0 for equity.
    S = mid of the underlying tick (trade symbol = underlying), r = FUTURES_RISK_FREE_RATE,
    q / expiry_date from the trade, T = days to expiry / 365 (F = S at and after expiry).
    """
    asset_class = "FUTURES"

    def quote(self, tick, trade):
        if trade["expiry_date"] is None or trade["dividend_yield"] is None:
            raise ValueError("Futures trade missing expiry_date or dividend_yield")
        spot = tick.get("mid") or tick.get("last")
        futures_price = self.cost_of_carry_price(
            spot, FUTURES_RISK_FREE_RATE, trade["dividend_yield"], self.time_to_expiry(trade["expiry_date"]))
        return Quote(futures_price * self.multiplier * trade["quantity"], futures_price)

    @staticmethod
    def time_to_expiry(expiry_date):
        days = (expiry_date - datetime.now(timezone.utc).date()).days
        return max(days / 365.0, 0.0)

    @staticmethod
    def cost_of_carry_price(spot, risk_free_rate, dividend_yield, time_years):
        """Same formula as trade-generation calculate_futures_price and frontend calculateFuturesPrice"""
        return spot * (1 + (risk_free_rate - dividend_yield) * time_years)


class OptionsPnLService(PnLService):
    """European equity option, Black-Scholes with continuous dividend yield.
    Live providers (v2): underlying tick by trade.symbol (spot = mid/last), official CURVE_POINT curve by currency
    (USD -> USD_TREASURY, EUR -> EUR_YIELD, PLN -> PLN_REFERENCE_RATE), volatility & dividend_yield from trade
    (fallback to OPTION_VOLATILITY / OPTION_DIVIDEND_YIELD constants), T from expiry_date (fallback: maturity_years).
    Simulated v1 (GENERATED): option tick (<SYM>_EU_OPTION), underlying tick, USD_YIELD curve.
    trade_price is the premium paid/received per unit, so unrealized PnL = (model price - premium) * qty (BUY).
    """
    asset_class = "EUROPEAN_OPTION"
    curve_name = "USD_YIELD"
    OPTION_CURVES = {
        "USD": "USD_TREASURY",
        "EUR": "EUR_YIELD",
        "PLN": "PLN_REFERENCE_RATE",
    }
    seconds_per_year = 365.0 * 24 * 3600

    def market_data_key(self, trade):
        source = self.trade_source(trade)
        if source == DEFAULT_MARKET_DATA_SOURCE:
            return source, trade["symbol"], trade["underlying_symbol"]
        return source, trade["symbol"], trade["trade_currency"]

    def get_market_data(self, key):
        source, symbol, third = key
        if source == DEFAULT_MARKET_DATA_SOURCE:
            underlying_symbol = third
            option_tick = self.valuation_engine.get_current_tick(symbol, source)
            if not option_tick:
                return None
            if option_tick.get("underlying_symbol") != underlying_symbol:
                self.log.warning("option_underlying_mismatch", symbol=symbol, trade_underlying=underlying_symbol,
                                 tick_underlying=option_tick.get("underlying_symbol"))
                return None
            underlying = self.valuation_engine.get_current_tick(underlying_symbol, source)
            curve = self.valuation_engine.get_curve(self.curve_name)
            if not (underlying and curve):
                return None
            return {"option": option_tick, "underlying": underlying, "curve": curve}

        currency = third
        curve_name = self.OPTION_CURVES.get(currency)
        if not curve_name:
            return None
        underlying = self.valuation_engine.get_current_tick(symbol, source)
        points = self.valuation_engine.get_curve_points(curve_name)
        if not (underlying and points):
            return None
        return {"underlying": underlying, "curve_points": points, "curve_name": curve_name}

    def iter_closed(self):
        """Realized PnL at the model price on settlement (one cycle after close); close_price is not used.
        Trades without market data stay unsettled and are retried next cycle.
        """
        yield from self._closed_at_market(self.valuation_engine.get_closed_trades(self.asset_class))

    def trade_multiplier(self, trade):
        return trade.get("contract_size") or self.multiplier

    def quote(self, market_data, trade):
        time_years = self.time_to_expiry(trade)
        spot = market_data["underlying"].get("mid") or market_data["underlying"].get("last")
        if "curve_points" in market_data:
            rate = self.risk_free_rate_from_points(market_data["curve_points"], time_years, market_data["curve_name"])
            volatility = trade["volatility"] if trade.get("volatility") is not None else OPTION_VOLATILITY
            dividend_yield = trade["dividend_yield"] if trade.get("dividend_yield") is not None else OPTION_DIVIDEND_YIELD
        else:
            option_tick = market_data["option"]
            rate = self.risk_free_rate(market_data["curve"], time_years)
            volatility = option_tick["volatility"]
            dividend_yield = option_tick.get("dividend_yield", 0.0)
        price = self.black_scholes_price(
            trade["option_type"], spot, trade["strike"], time_years, rate, volatility, dividend_yield,
        )
        return Quote(price * trade["quantity"] * self.trade_multiplier(trade), price)

    def risk_free_rate(self, curve, t):
        """Zero yield at t from USD_YIELD (v1), flat before the first tenor (1Y)"""
        curve_points = self.curve_points(curve)
        if t <= curve_points[0]["tenor_years"]:
            zero_yield = curve_points[0]["rate"]
        else:
            zero_yield = self.interpolate_rate(curve_points, t)
        if zero_yield is None:
            raise ValueError(f"t={t} outside curve {curve['curve_name']} range")
        return math.log(1 + zero_yield)

    def risk_free_rate_from_points(self, raw_points, t, curve_name):
        """Zero yield at t from CURVE_POINT cache (v2), flat before the first tenor and for single-point curves (e.g. PLN 1D)"""
        points = sorted(
            ({"tenor_years": self.tenor_to_years(tenor), "rate": point.get("rate")}
             for tenor, point in raw_points.items() if point.get("rate") is not None),
            key=lambda p: p["tenor_years"],
        )
        if not points:
            raise ValueError(f"No usable points on curve {curve_name}")
        if len(points) == 1 or t <= points[0]["tenor_years"]:
            zero_yield = points[0]["rate"]
        else:
            zero_yield = self.interpolate_rate(points, t)
        if zero_yield is None:
            raise ValueError(f"t={t} outside curve {curve_name} range")
        return math.log(1 + zero_yield)

    def time_to_expiry(self, trade):
        if trade.get("expiry_date") is not None:
            days = (trade["expiry_date"] - datetime.now(timezone.utc).date()).days
            return max(days / 365.0, 0.0)
        elapsed = (datetime.now(timezone.utc) - trade["trade_date"]).total_seconds() / self.seconds_per_year
        return max(trade["maturity_years"] - elapsed, 0.0)

    @staticmethod
    def normal_cdf(x):
        return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))

    @classmethod
    def black_scholes_price(cls, option_type, spot, strike, time_years, rate, volatility, dividend_yield=0.0):
        """Price per unit (same formula as trade-generation calculate_black_scholes_price and frontend)"""
        if spot is None or strike is None or spot <= 0 or strike <= 0:
            raise ValueError(f"spot and strike must be positive, got spot={spot!r}, strike={strike!r}")
        if time_years <= 0:
            intrinsic = spot - strike if option_type == "CALL" else strike - spot
            return max(intrinsic, 0.0)
        if volatility is None or volatility <= 0:
            raise ValueError(f"volatility must be positive, got {volatility!r}")
        sqrt_t = math.sqrt(time_years)
        d1 = (math.log(spot / strike) + (rate - dividend_yield + 0.5 * volatility ** 2) * time_years) / (volatility * sqrt_t)
        d2 = d1 - volatility * sqrt_t
        discounted_spot = spot * math.exp(-dividend_yield * time_years)
        discounted_strike = strike * math.exp(-rate * time_years)
        if option_type == "CALL":
            return discounted_spot * cls.normal_cdf(d1) - discounted_strike * cls.normal_cdf(d2)
        if option_type == "PUT":
            return discounted_strike * cls.normal_cdf(-d2) - discounted_spot * cls.normal_cdf(-d1)
        raise ValueError(f"Unsupported option_type: {option_type}")


class InterestRateSwapPnLService(PnLService):
    """IRS in USD / EUR: NPV = receive leg PV - pay leg PV (PAY_FIXED: floating - fixed, RECEIVE_FIXED: fixed - floating).
    The contract names its discount curve (DFs of both legs) and forward curve (floating rates = DF ratios of its DFs);
    market-data builds both (CURVE events). Without a choice the currency's term curves are used.
    fixed_rate is annual and each period accrues 1 / payments_per_year (no calendars or day count).
    Time passes: only payments after now are valued, measured from trade_date. No upfront premium, so unrealized PnL = NPV.
    """
    asset_class = "IRS"
    # currency -> market-data curves, first = default; same catalog as trade-action and trade-generation - change together
    DISCOUNT_CURVES = {
        "USD": ("USD_TREASURY_DISCOUNT", "USD_SOFR_DISCOUNT"),
        "EUR": ("EUR_YIELD_DISCOUNT", "EUR_ESTR_DISCOUNT"),
    }
    FORWARD_CURVES = {
        "USD": ("USD_TREASURY_FORWARD", "USD_SOFR_FORWARD"),
        "EUR": ("EUR_YIELD_FORWARD", "EUR_ESTR_FORWARD"),
    }
    PROVIDERS = {"USD": "FRED", "EUR": "ECB"}
    seconds_per_year = 365.0 * 24 * 3600

    def trade_curves(self, trade):
        currency = trade["trade_currency"]
        return (trade.get("discount_curve") or self.DISCOUNT_CURVES.get(currency, (None,))[0],
                trade.get("forward_curve") or self.FORWARD_CURVES.get(currency, (None,))[0])

    def market_data_key(self, trade):
        return (trade["trade_currency"], *self.trade_curves(trade))

    def get_market_data(self, key):
        currency, discount_name, forward_name = key
        if (discount_name not in self.DISCOUNT_CURVES.get(currency, ())
                or forward_name not in self.FORWARD_CURVES.get(currency, ())):
            return None
        discount = self.valuation_engine.get_curve(discount_name)
        forward = self.valuation_engine.get_curve(forward_name)
        if not (discount and forward):
            return None
        try:
            return {"discount": self.df_curve(discount, "rates"), "forward": self.df_curve(forward, "discount_factors")}
        except (ValueError, KeyError, TypeError):
            self.log.warning("curve_unusable", curves=[discount_name, forward_name], exc_info=True)
            return None

    @staticmethod
    def df_curve(event, df_field):
        """CURVE event -> node times and ln DF from D(0) = 1"""
        return {
            "curve_name": event["curve_name"],
            "as_of_date": event.get("as_of_date"),
            "times": [0.0, *event["year_fractions"]],
            "log_dfs": [0.0, *(math.log(df) for df in event[df_field])],
        }

    def _valuation(self, trade, fair_value, unrealized_pnl=0.0, realized_pnl=0.0):
        """IRS is priced from the curve provider, not from the trade's tick source"""
        valuation = super()._valuation(trade, fair_value, unrealized_pnl, realized_pnl)
        valuation["market_data_source"] = self.PROVIDERS[trade["trade_currency"]]
        return valuation

    def iter_active(self):
        trades = self.valuation_engine.get_active_trades(self.asset_class)
        for trade, curves in self._with_changed_market_data(trades):
            with self._skip_failed_valuation(trade):
                quote = self.quote(curves, trade)
                yield {**self._valuation(trade, quote.fair_value, unrealized_pnl=round(quote.fair_value, 2)),
                       **quote.details}

    def iter_closed(self):
        """Realized PnL = NPV on the curves at settlement (one cycle after close); close_price is not used.
        Trades without curves or outside their range stay unsettled and are retried next cycle.
        """
        trades = self.valuation_engine.get_closed_trades(self.asset_class)
        for trade, curves in self._with_market_data(trades):
            with self._skip_failed_valuation(trade):
                quote = self.quote(curves, trade)
                yield {**self._valuation(trade, quote.fair_value, realized_pnl=round(quote.fair_value, 2)),
                       **quote.details}

    def quote(self, curves, trade):
        if trade["payments_per_year"] <= 0:
            raise ValueError(f"payments_per_year must be positive, got {trade['payments_per_year']!r}")
        elapsed_years = max((datetime.now(timezone.utc) - trade["trade_date"]).total_seconds() / self.seconds_per_year, 0.0)
        swap = self.price_swap(
            curves, trade["notional"], trade["fixed_rate"], trade["maturity_years"],
            trade["payments_per_year"], trade["direction"], elapsed_years,
        )
        details = {
            "discount_curve": curves["discount"]["curve_name"],
            "forward_curve": curves["forward"]["curve_name"],
            "pv_fixed_leg": round(swap["pv_fixed_leg"], 2),
            "pv_floating_leg": round(swap["pv_floating_leg"], 2),
            "par_rate": round(swap["par_rate"], 8) if swap["par_rate"] is not None else None,
            "curves_as_of": self.curves_as_of(curves),
        }
        return SwapQuote(swap["npv"], swap["npv"], details)

    @staticmethod
    def curves_as_of(curves):
        return {curve["curve_name"]: curve["as_of_date"] for curve in (curves["discount"], curves["forward"])}

    @classmethod
    def discount_factor(cls, curve, t):
        """DF log-linear between the curve nodes (constant forward within a month); no extrapolation"""
        if t <= 0:
            return 1.0
        times, log_dfs = curve["times"], curve["log_dfs"]
        if t > times[-1] + 1e-9:
            raise ValueError(f"t={t} outside curve {curve['curve_name']} range [0, {times[-1]}]")
        i = min(bisect.bisect_left(times, t), len(times) - 1)
        weight = (t - times[i - 1]) / (times[i] - times[i - 1])
        return math.exp(log_dfs[i - 1] + weight * (log_dfs[i] - log_dfs[i - 1]))

    @classmethod
    def price_swap(cls, curves, notional, fixed_rate, maturity_years, payments_per_year, direction, elapsed_years=0.0):
        """NPV, leg PVs and par rate of the remaining schedule; par_rate is None after the last payment"""
        schedule = cls.build_schedule(curves, maturity_years, payments_per_year, elapsed_years)
        pv_fixed = cls.pv_fixed_leg(schedule, notional, fixed_rate)
        pv_floating = cls.pv_floating_leg(schedule, notional)
        if direction == "PAY_FIXED":
            npv = pv_floating - pv_fixed
        elif direction == "RECEIVE_FIXED":
            npv = pv_fixed - pv_floating
        else:
            raise ValueError(f"Unsupported IRS direction: {direction}")
        annuity = cls.calculate_annuity(schedule, notional)
        return {
            "npv": npv,
            "pv_fixed_leg": pv_fixed,
            "pv_floating_leg": pv_floating,
            "annuity": annuity,
            "par_rate": pv_floating / annuity if annuity else None,
        }

    @classmethod
    def build_schedule(cls, curves, maturity_years, payments_per_year, elapsed_years=0.0):
        """Payments after elapsed_years: DF from the discount curve, rate from the forward curve;
        the period in progress uses the forward over the stub from now to its payment"""
        discount, forward = curves["discount"], curves["forward"]
        accrual = 1.0 / payments_per_year
        schedule = []
        for period_number in range(1, round(maturity_years * payments_per_year) + 1):
            payment_time = period_number * accrual - elapsed_years
            if payment_time <= 0:
                continue
            start_time = max(payment_time - accrual, 0.0)
            df_ratio = cls.discount_factor(forward, start_time) / cls.discount_factor(forward, payment_time)
            forward_rate = (df_ratio - 1) / (payment_time - start_time)
            schedule.append({
                "payment_time": payment_time,
                "accrual": accrual,
                "discount_factor": cls.discount_factor(discount, payment_time),
                "forward_rate": forward_rate,
            })
        return schedule

    @staticmethod
    def pv_fixed_leg(schedule, notional, fixed_rate):
        return sum(notional * fixed_rate * period["accrual"] * period["discount_factor"]
                   for period in schedule)

    @staticmethod
    def pv_floating_leg(schedule, notional):
        return sum(notional * period["forward_rate"] * period["accrual"] * period["discount_factor"]
                   for period in schedule)

    @staticmethod
    def calculate_annuity(schedule, notional):
        return sum(notional * period["accrual"] * period["discount_factor"] for period in schedule)

    def indicative_quote(self, currency, discount_curve, forward_curve, maturity_years, payments_per_year,
                         notional=1.0, fixed_rate=None, direction="PAY_FIXED"):
        """Par rate and leg PVs of a new swap on the current curves (fixed_rate None = at par).
        ValueError: invalid request; LookupError: a curve has no usable data yet"""
        for curve_name, catalog in ((discount_curve, self.DISCOUNT_CURVES), (forward_curve, self.FORWARD_CURVES)):
            if curve_name not in catalog.get(currency, ()):
                raise ValueError(f"{curve_name!r} is not an IRS curve for {currency!r}")
        curves = self.get_market_data((currency, discount_curve, forward_curve))
        if curves is None:
            raise LookupError(f"No usable data for {discount_curve} / {forward_curve} yet")
        if fixed_rate is None:
            fixed_rate = self.price_swap(curves, notional, 0.0, maturity_years, payments_per_year, direction)["par_rate"]
        swap = self.price_swap(curves, notional, fixed_rate, maturity_years, payments_per_year, direction)
        return {
            "currency": currency,
            "discount_curve": discount_curve,
            "forward_curve": forward_curve,
            "maturity_years": maturity_years,
            "payments_per_year": payments_per_year,
            "notional": notional,
            "direction": direction,
            "fixed_rate": fixed_rate,
            "par_rate": swap["par_rate"],
            "pv_fixed_leg": round(swap["pv_fixed_leg"], 2),
            "pv_floating_leg": round(swap["pv_floating_leg"], 2),
            "annuity": round(swap["annuity"], 2),
            "npv": round(swap["npv"], 2),
            "curves_as_of": self.curves_as_of(curves),
        }


PNL_SERVICES = {cls.asset_class: cls for cls in (
    EquityPnLService,
    FixedIncomePnLService,
    ForexPnLService,
    CommodityPnLService,
    FuturesPnLService,
    OptionsPnLService,
    InterestRateSwapPnLService,
)}


class PnLServices:
    """All registered PnLService subclasses behind one facade used by main.py"""

    def __init__(self, valuation_engine):
        self.services = {asset_class: cls(valuation_engine) for asset_class, cls in PNL_SERVICES.items()}

    def calculate_active(self, asset_class):
        return self.services[asset_class].calculate_active()

    def active_trade_ids(self, asset_class):
        return self.services[asset_class].active_trade_ids()

    def calculate_closed_positions(self, asset_class, alpha_beta_by_book=None):
        return self.services[asset_class].calculate_closed(alpha_beta_by_book)

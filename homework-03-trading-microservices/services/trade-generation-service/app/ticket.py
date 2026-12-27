import calendar
import math
import uuid
from datetime import date, datetime, timezone

import structlog

from action_client import TradeActionUnavailable
from book_client import BooksUnavailable
from config import (
    BOND_COUPON_RATE_RANGE, BOND_MATURITY_YEARS_RANGE,
    FUTURES_DIVIDEND_YIELD_RANGE, FUTURES_EXPIRY_MONTHS, FUTURES_RISK_FREE_RATE,
    OPTION_DEFAULT_CONTRACT_SIZE, OPTION_DIVIDEND_YIELD, OPTION_EXPIRY_MONTHS, OPTION_PREMIUM_RATE,
    OPTION_RATE_CURVES, OPTION_TYPES, OPTION_VOLATILITY,
    TICKET_ASSET_CLASSES, TICKET_BOND_CURVES,
    TICKET_BOND_PROVIDERS, TICKET_CURRENCIES, TICKET_FUTURES_PROVIDERS, TICKET_MAX_SYMBOL_LENGTH,
    TICKET_OPTION_PROVIDERS, TICKET_PROVIDERS, TICKET_SIDES, TICKET_SOURCE, TICKET_SYMBOL_PATTERN,
)
from market_data_client import LIVE, MarketDataUnavailable
from shared.trading_shared.audit import AuditEventType, log_audit_error

TEXT_FIELDS = ("asset_class", "symbol", "side", "trade_currency", "market_data_source", "expiry_tenor", "option_type")
NUMERIC_FIELDS = ("quantity", "maturity_years", "coupon_rate", "face_value", "dividend_yield", "futures_price", "strike", "contract_size")
TICKET_REQUIRED_FIELDS = ("book_id", "asset_class", "symbol", "side", "quantity", "trade_currency", "market_data_source")


def is_finite_number(value):
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)


def is_positive_number(value):
    return is_finite_number(value) and value > 0


def calculate_bond_pv(face_value, coupon_rate, yield_rates):
    """PV of one bond unit; yield_rates[t-1] discounts the year-t cash flow (same formula as pricing-service)"""
    annual_coupon = face_value * coupon_rate
    maturity_years = len(yield_rates)
    pv = 0.0
    for year, yield_rate in enumerate(yield_rates, start=1):
        cash_flow = annual_coupon + (face_value if year == maturity_years else 0.0)
        pv += cash_flow / (1 + yield_rate) ** year
    return pv


def add_months(start, months):
    """Same day N months later, clamped to the month end (Aug 31 + 6M -> Feb 28)"""
    month_index = start.month - 1 + months
    year, month = start.year + month_index // 12, month_index % 12 + 1
    return date(year, month, min(start.day, calendar.monthrange(year, month)[1]))


def calculate_futures_price(spot, risk_free_rate, dividend_yield, time_years):
    """Equity futures cost of carry F = S * (1 + (r - q) * T) (same formula as pricing-service FuturesPnLService)"""
    return spot * (1 + (risk_free_rate - dividend_yield) * time_years)


def _normal_cdf(x):
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def calculate_black_scholes_price(option_type, spot, strike, time_years, rate, volatility, dividend_yield=0.0):
    """European option Black-Scholes price per unit (same formula as pricing-service OptionsPnLService)"""
    if time_years <= 0:
        intrinsic = spot - strike if option_type == "CALL" else strike - spot
        return max(intrinsic, 0.0)
    sqrt_t = math.sqrt(time_years)
    d1 = (math.log(spot / strike) + (rate - dividend_yield + 0.5 * volatility ** 2) * time_years) / (volatility * sqrt_t)
    d2 = d1 - volatility * sqrt_t
    discounted_spot = spot * math.exp(-dividend_yield * time_years)
    discounted_strike = strike * math.exp(-rate * time_years)
    if option_type == "CALL":
        return discounted_spot * _normal_cdf(d1) - discounted_strike * _normal_cdf(d2)
    return discounted_strike * _normal_cdf(-d2) - discounted_spot * _normal_cdf(-d1)


class TradeTicketUnavailable(ValueError):
    """A downstream dependency is unavailable (market-data stream, books, trade-action): HTTP 503, still audited"""


class TradeTicketValidation:
    """Synchronous validation of a manual trade ticket before pushing OPEN_TRADE to trade-action-service"""

    def __init__(self, book_client):
        self.book_client = book_client
        self.log = structlog.get_logger()

    def reject_trade(self, ticket, message, error_cls=ValueError):
        """Audit-log a validation failure (TRADE_REJECTED) and raise to stop processing"""
        log_audit_error(
            self.log,
            AuditEventType.TRADE_REJECTED,
            message,
            entity_type="TradeTicket",
            entity_id=ticket.get("client_request_id", "N/A"),
            action=ticket,
        )
        raise error_cls(message)

    def reject_unavailable(self, ticket, message):
        self.reject_trade(ticket, message, error_cls=TradeTicketUnavailable)

    def validate_ticket(self, ticket):
        for field in TICKET_REQUIRED_FIELDS:
            if ticket.get(field) in (None, ""):
                self.reject_trade(ticket, f"Missing required field: {field}")

        self._require_choice(ticket, "asset_class", TICKET_ASSET_CLASSES)
        self._require_choice(ticket, "side", TICKET_SIDES)
        self._require_choice(ticket, "trade_currency", TICKET_CURRENCIES)
        if ticket["asset_class"] == "BOND":
            self._require_choice(ticket, "market_data_source", TICKET_BOND_PROVIDERS)
            if (ticket["market_data_source"], ticket["trade_currency"]) not in TICKET_BOND_CURVES:
                self.reject_trade(
                    ticket,
                    f"{ticket['market_data_source']} does not support {ticket['trade_currency']} bond yield curves",
                )
            self.validate_bond_fields(ticket)
        elif ticket["asset_class"] == "FUTURES":
            self._require_choice(ticket, "market_data_source", TICKET_FUTURES_PROVIDERS)
            self.validate_futures_fields(ticket)
        elif ticket["asset_class"] == "EUROPEAN_OPTION":
            self._require_choice(ticket, "market_data_source", TICKET_OPTION_PROVIDERS)
            self.validate_option_fields(ticket)
        else:
            self._require_choice(ticket, "market_data_source", TICKET_PROVIDERS)

        symbol = ticket["symbol"]
        if len(symbol) > TICKET_MAX_SYMBOL_LENGTH or not TICKET_SYMBOL_PATTERN.match(symbol):
            self.reject_trade(ticket, f"Invalid symbol: {symbol!r}")
        if not is_positive_number(ticket["quantity"]):
            self.reject_trade(ticket, f"quantity must be a positive number, got: {ticket['quantity']!r}")

        self.validate_book(ticket)

    def validate_bond_fields(self, ticket):
        """Validate bond-specific fields (maturity_years, coupon_rate, face_value) before submission"""
        for field in ("maturity_years", "coupon_rate", "face_value"):
            if ticket.get(field) in (None, ""):
                self.reject_trade(ticket, f"Missing required bond field: {field}")
            if not is_finite_number(ticket[field]):
                self.reject_trade(ticket, f"Bond field {field} must be a finite number, got: {ticket[field]!r}")

        min_years, max_years = BOND_MATURITY_YEARS_RANGE
        maturity_years = ticket["maturity_years"]
        if not min_years <= maturity_years <= max_years or not math.isclose(maturity_years, round(maturity_years)):
            self.reject_trade(ticket, f"maturity_years must be a whole number within [{min_years}, {max_years}]")

        min_coupon, max_coupon = BOND_COUPON_RATE_RANGE
        if not min_coupon <= ticket["coupon_rate"] <= max_coupon:
            self.reject_trade(ticket, f"coupon_rate must be within [{min_coupon}, {max_coupon}] (decimal, e.g. 0.05)")
        if ticket["face_value"] <= 0:
            self.reject_trade(ticket, f"face_value must be positive, got: {ticket['face_value']!r}")

    def validate_futures_fields(self, ticket):
        """Validate equity futures fields (expiry_tenor, dividend_yield, futures_price) before submission"""
        for field in ("expiry_tenor", "dividend_yield", "futures_price"):
            if ticket.get(field) in (None, ""):
                self.reject_trade(ticket, f"Missing required futures field: {field}")
        self._require_choice(ticket, "expiry_tenor", FUTURES_EXPIRY_MONTHS)
        if not is_positive_number(ticket["futures_price"]):
            self.reject_trade(ticket, f"futures_price must be a positive number, got: {ticket['futures_price']!r}")
        min_yield, max_yield = FUTURES_DIVIDEND_YIELD_RANGE
        if not is_finite_number(ticket["dividend_yield"]) or not min_yield <= ticket["dividend_yield"] <= max_yield:
            self.reject_trade(ticket, f"dividend_yield must be within [{min_yield}, {max_yield}] (decimal, e.g. 0.018)")

    def validate_option_fields(self, ticket):
        """Validate European equity option fields (option_type, strike, contract_size, expiry_tenor) before submission"""
        for field in ("option_type", "strike", "contract_size", "expiry_tenor"):
            if ticket.get(field) in (None, ""):
                self.reject_trade(ticket, f"Missing required option field: {field}")
        self._require_choice(ticket, "option_type", OPTION_TYPES)
        self._require_choice(ticket, "expiry_tenor", OPTION_EXPIRY_MONTHS)
        if not is_positive_number(ticket["strike"]):
            self.reject_trade(ticket, f"strike must be a positive number, got: {ticket['strike']!r}")
        if not is_positive_number(ticket["contract_size"]):
            self.reject_trade(ticket, f"contract_size must be a positive number, got: {ticket['contract_size']!r}")

    def validate_book(self, ticket):
        """The book must exist, be active and accept the trade's asset class (EQUITY_BOOK takes no FX trades)"""
        try:
            book_id = uuid.UUID(str(ticket["book_id"]))
        except ValueError:
            self.reject_trade(ticket, f"Invalid book_id: {ticket['book_id']!r}")
        try:
            book = self.book_client.get_book(book_id)
        except BooksUnavailable as exc:
            self.reject_unavailable(ticket, str(exc))
        if book is None:
            self.reject_trade(ticket, f"Book {book_id} does not exist")
        if not book.get("is_active", True):
            self.reject_trade(ticket, f"Book {book['name']} is inactive")
        if book.get("expected_asset_class") != ticket["asset_class"]:
            self.reject_trade(
                ticket,
                f"Book {book['name']} accepts only {book.get('expected_asset_class')} trades, got {ticket['asset_class']}",
            )

    def validate_quote(self, ticket, quote):
        """Only a LIVE quote in the trade currency can price a ticket"""
        source, symbol = ticket["market_data_source"], ticket["symbol"]
        if quote.get("status") != LIVE:
            reason = quote.get("error") or "no live quote"
            self.reject_trade(ticket, f"{source} quote for {symbol} is {quote.get('status')}: {reason}")
        if ticket["asset_class"] == "BOND":
            yield_rate = quote.get("yield")
            if not is_finite_number(yield_rate) or yield_rate <= -1:
                self.reject_trade(ticket, f"{source} returned no valid yield for {ticket['trade_currency']}")
        else:
            if not is_positive_number(quote.get("spot")):
                self.reject_trade(ticket, f"{source} returned no valid price for {symbol}")
        currency = quote.get("currency")
        if currency and currency != ticket["trade_currency"]:
            self.reject_trade(ticket, f"{source} quotes {symbol} in {currency}, trade currency is {ticket['trade_currency']}")

    def _require_choice(self, ticket, field, choices):
        if ticket[field] not in choices:
            self.reject_trade(ticket, f"Invalid {field}: {ticket[field]!r}. Must be one of {list(choices)}")


class TradeTicketService:
    """Manual trade: synchronous validation (book, asset class, live SSE quote) -> OPEN_TRADE -> trade-action-service"""

    def __init__(self, validation, market_data_client, action_client):
        self.validation = validation
        self.market_data = market_data_client
        self.action_client = action_client
        self.log = structlog.get_logger()

    @staticmethod
    def options():
        return {
            "asset_classes": list(TICKET_ASSET_CLASSES),
            "sides": list(TICKET_SIDES),
            "currencies": list(TICKET_CURRENCIES),
            "providers": list(TICKET_PROVIDERS),
            "bond_providers": list(TICKET_BOND_PROVIDERS),
            "bond_curves": {currency: provider for (provider, currency) in TICKET_BOND_CURVES},
            "futures_providers": list(TICKET_FUTURES_PROVIDERS),
            "futures_expiry_tenors": list(FUTURES_EXPIRY_MONTHS),
            "futures_risk_free_rate": FUTURES_RISK_FREE_RATE,
            "option_providers": list(TICKET_OPTION_PROVIDERS),
            "option_types": list(OPTION_TYPES),
            "option_expiry_tenors": list(OPTION_EXPIRY_MONTHS),
            "option_volatility": OPTION_VOLATILITY,
            "option_dividend_yield": OPTION_DIVIDEND_YIELD,
            "option_premium_rate": OPTION_PREMIUM_RATE,
            "option_default_contract_size": OPTION_DEFAULT_CONTRACT_SIZE,
            "option_rate_curves": dict(OPTION_RATE_CURVES),
        }

    @staticmethod
    def normalize_ticket(raw):
        """Copy of the ticket form: trimmed upper-case codes, numeric fields; invalid values are left for validation"""
        ticket = {key: raw.get(key) for key in ("book_id", *NUMERIC_FIELDS, *TEXT_FIELDS)}
        for field in TEXT_FIELDS:
            if isinstance(ticket[field], str):
                ticket[field] = ticket[field].strip().upper()
        if isinstance(ticket["book_id"], str):
            ticket["book_id"] = ticket["book_id"].strip()
        for field in NUMERIC_FIELDS:
            if isinstance(ticket[field], str) and ticket[field].strip():
                try:
                    ticket[field] = float(ticket[field])
                except ValueError:
                    pass
        # One option trade = one contract; position size is contract_size
        if ticket["asset_class"] == "EUROPEAN_OPTION":
            ticket["quantity"] = 1.0
        ticket["client_request_id"] = f"ticket-{uuid.uuid4()}"
        return ticket

    def submit(self, raw):
        """Validate, price from the SSE quote cache, and push OPEN_TRADE to trade-action-service"""
        ticket = self.normalize_ticket(raw)
        self.validation.validate_ticket(ticket)
        try:
            if ticket["asset_class"] == "BOND":
                quote = self.market_data.get_bond_quote(
                    ticket["market_data_source"], ticket["trade_currency"], int(round(ticket["maturity_years"])))
            else:
                quote = self.market_data.get_quote(ticket["market_data_source"], ticket["asset_class"], ticket["symbol"])
        except MarketDataUnavailable as exc:
            self.validation.reject_unavailable(ticket, str(exc))
        self.validation.validate_quote(ticket, quote)

        option_rate = None
        if ticket["asset_class"] == "EUROPEAN_OPTION":
            today = datetime.now(timezone.utc).date()
            expiry_date = add_months(today, OPTION_EXPIRY_MONTHS[ticket["expiry_tenor"]])
            time_years = (expiry_date - today).days / 365.0
            option_rate = self.market_data.get_option_risk_free_rate(ticket["trade_currency"], time_years)

        action = self._open_trade_action(ticket, quote, option_rate=option_rate)
        try:
            self.action_client.submit_action(action)
        except TradeActionUnavailable as exc:
            self.validation.reject_unavailable(ticket, str(exc))

        self.log.info(
            "trade_ticket_submitted", entity_type="TradeTicket", entity_id=ticket["client_request_id"],
            symbol=ticket["symbol"], market_data_source=ticket["market_data_source"],
            trade_price=action["trade_price"], price_timestamp=action["price_timestamp"],
        )
        response_fields = [
            "client_request_id", "book_id", "asset_class", "symbol", "side", "quantity", "trade_price",
            "trade_currency", "market_data_source", "price_timestamp", "trade_date",
        ]
        if ticket["asset_class"] == "BOND":
            response_fields.extend(("maturity_years", "coupon_rate", "face_value"))
        elif ticket["asset_class"] == "FUTURES":
            response_fields.extend(("instrument_id", "expiry_date", "dividend_yield"))
        elif ticket["asset_class"] == "EUROPEAN_OPTION":
            response_fields.extend(("instrument_id", "option_type", "strike", "contract_size", "expiry_date", "volatility", "dividend_yield"))
        return {key: action[key] for key in response_fields}

    @staticmethod
    def _open_trade_action(ticket, quote, option_rate=None):
        trade_date = datetime.now(timezone.utc)
        action = {
            "action_type": "OPEN_TRADE",
            "client_request_id": ticket["client_request_id"],
            "book_id": ticket["book_id"],
            "asset_class": ticket["asset_class"],
            "symbol": ticket["symbol"],
            "instrument_id": ticket["symbol"],
            "side": ticket["side"],
            "quantity": ticket["quantity"],
            "trade_currency": ticket["trade_currency"],
            "trade_date": trade_date.isoformat(),
            "source": TICKET_SOURCE,
            "market_data_source": ticket["market_data_source"],
            "price_timestamp": quote["timestamp"],
            "trade_metadata": {"quote_received_at": quote.get("received_at"), "quote_currency": quote.get("currency")},
        }
        if ticket["asset_class"] == "BOND":
            maturity_years = int(round(ticket["maturity_years"]))
            action["maturity_years"] = maturity_years
            action["coupon_rate"] = ticket["coupon_rate"]
            action["face_value"] = ticket["face_value"]
            action["trade_price"] = round(
                calculate_bond_pv(ticket["face_value"], ticket["coupon_rate"], quote["yields"]), 4
            )
            action["trade_metadata"].update({
                "yield": quote.get("yield"),
                "curve_name": quote.get("curve_name"),
                "as_of_date": quote.get("as_of_date"),
            })
        elif ticket["asset_class"] == "FUTURES":
            spot = quote["spot"]
            expiry_date = add_months(trade_date.date(), FUTURES_EXPIRY_MONTHS[ticket["expiry_tenor"]])
            time_years = (expiry_date - trade_date.date()).days / 365.0
            model_price = round(
                calculate_futures_price(spot, FUTURES_RISK_FREE_RATE, ticket["dividend_yield"], time_years), 4)
            action["instrument_id"] = f"{ticket['symbol']}_FUT_{expiry_date.isoformat()}"
            action["expiry_date"] = expiry_date.isoformat()
            action["dividend_yield"] = ticket["dividend_yield"]
            action["trade_price"] = ticket["futures_price"]
            action["trade_metadata"].update({
                "spot": spot,
                "expiry_tenor": ticket["expiry_tenor"],
                "time_to_expiry_years": time_years,
                "risk_free_rate": FUTURES_RISK_FREE_RATE,
                "carry_rate": FUTURES_RISK_FREE_RATE - ticket["dividend_yield"],
                "model_price": model_price,
                "basis": round(model_price - spot, 4),
                "price_minus_model": round(ticket["futures_price"] - model_price, 4),
            })
        elif ticket["asset_class"] == "EUROPEAN_OPTION":
            spot = quote["spot"]
            expiry_date = add_months(trade_date.date(), OPTION_EXPIRY_MONTHS[ticket["expiry_tenor"]])
            time_years = (expiry_date - trade_date.date()).days / 365.0
            premium = round(spot * OPTION_PREMIUM_RATE, 4)
            model_price = (
                round(calculate_black_scholes_price(
                    ticket["option_type"], spot, ticket["strike"], time_years, option_rate,
                    OPTION_VOLATILITY, OPTION_DIVIDEND_YIELD,
                ), 4)
                if option_rate is not None else None
            )
            break_even = round(
                ticket["strike"] + premium if ticket["option_type"] == "CALL" else ticket["strike"] - premium, 4
            )
            action["instrument_id"] = f"{ticket['symbol']}_{ticket['option_type']}_{ticket['strike']}_{expiry_date.isoformat()}"
            action["underlying_symbol"] = ticket["symbol"]
            action["option_type"] = ticket["option_type"]
            action["strike"] = ticket["strike"]
            action["contract_size"] = ticket["contract_size"]
            action["expiry_date"] = expiry_date.isoformat()
            action["maturity_years"] = round(time_years, 6)
            action["volatility"] = OPTION_VOLATILITY
            action["dividend_yield"] = OPTION_DIVIDEND_YIELD
            action["trade_price"] = premium
            action["trade_metadata"].update({
                "spot": spot,
                "contract_size": ticket["contract_size"],
                "expiry_tenor": ticket["expiry_tenor"],
                "time_to_expiry_years": time_years,
                "volatility": OPTION_VOLATILITY,
                "dividend_yield": OPTION_DIVIDEND_YIELD,
                "premium_rate": OPTION_PREMIUM_RATE,
                "risk_free_rate": round(option_rate, 6) if option_rate is not None else None,
                "model_price": model_price,
                "break_even": break_even,
            })
        else:
            action["trade_price"] = quote["spot"]
        return action

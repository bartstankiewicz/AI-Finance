import math
import uuid
from datetime import date, datetime, timezone

import structlog

from shared.trading_shared.audit import log_audit_error, AuditEventType

IRS_SIDE_BY_DIRECTION = {"PAY_FIXED": "BUY", "RECEIVE_FIXED": "SELL"}
# currency -> market-data curves a swap may use (same catalog as pricing and trade-generation)
IRS_CURVES = {
    "discount_curve": {"USD": ("USD_TREASURY_DISCOUNT", "USD_SOFR_DISCOUNT"),
                       "EUR": ("EUR_YIELD_DISCOUNT", "EUR_ESTR_DISCOUNT")},
    "forward_curve": {"USD": ("USD_TREASURY_FORWARD", "USD_SOFR_FORWARD"),
                      "EUR": ("EUR_YIELD_FORWARD", "EUR_ESTR_FORWARD")},
}
IRS_CURRENCIES = tuple(IRS_CURVES["discount_curve"])
IRS_PAYMENTS_PER_YEAR = (1, 2, 4, 12)
IRS_MAX_MATURITY_YEARS = 10
IRS_FIXED_RATE_RANGE = (-0.05, 0.20)
BOND_MATURITY_YEARS_RANGE = (1, 50)
BOND_COUPON_RATE_RANGE = (0.0, 0.50)
BOND_PAYMENTS_PER_YEAR = (1, 2, 4, 12)
FUTURES_DIVIDEND_YIELD_RANGE = (0.0, 0.20)
FUTURES_MAX_EXPIRY_DAYS = 366
OPTION_DIVIDEND_YIELD_RANGE = (0.0, 0.20)
OPTION_MAX_EXPIRY_DAYS = 366
OPEN_TRADE_REQUIRED_FIELDS = ("asset_class", "book_id", "symbol", "instrument_id", "quantity", "trade_price", "trade_currency")
# Market-data option tick symbol convention (v1 EUOptionMarketDataGenerator)
OPTION_SYMBOL_SUFFIX = "_EU_OPTION"


def option_symbol(underlying_symbol):
    return f"{underlying_symbol}{OPTION_SYMBOL_SUFFIX}"


def normalize_open_trade(action):
    """Copy of an OPEN_TRADE action with field aliases and derivable fields filled in"""
    action = dict(action)
    if action.get("trade_currency") is None and action.get("currency") is not None:
        action["trade_currency"] = action["currency"]
    action.setdefault("trade_date", datetime.now(timezone.utc).isoformat())
    if action.get("asset_class") == "EUROPEAN_OPTION" and action.get("underlying_symbol"):
        underlying = action["underlying_symbol"]
        if action.get("source") == "MANUAL" or (action.get("market_data_source") not in (None, "GENERATED")):
            action.setdefault("symbol", underlying)
            action.setdefault("instrument_id", f"{underlying}_{action.get('option_type')}_{action.get('strike')}_{action.get('expiry_date')}")
        else:
            action.setdefault("symbol", option_symbol(underlying))
            action.setdefault("instrument_id", f"{underlying}_{action.get('option_type')}_{action.get('strike')}_{action.get('maturity_years')}Y")
    return action


class TradeActionValidation:
    ENTITY_TYPE = "TradeAction"

    def __init__(self, repository):
        self.log = structlog.get_logger()
        self.repository = repository

    def reject_trade(self, action, message):
        """Audit-log a validation failure (TRADE_REJECTED) and raise to stop processing"""
        entity_id = action.get("trade_id") or action.get("client_request_id", "N/A")
        log_audit_error(
            self.log,
            AuditEventType.TRADE_REJECTED,
            message,
            entity_type=self.ENTITY_TYPE,
            entity_id=entity_id,
            action=action,
        )
        raise ValueError(message)

    def validate_open_trade(self, action):
        """Validate the action data for opening a trade"""
        for field in ["action_type", "client_request_id", "side"]:
            if not action.get(field):
                self.reject_trade(action, f"Missing required field: {field}")

        if action.get("action_type") != "OPEN_TRADE":
            self.reject_trade(action, f"Invalid action_type for opening trade: {action.get('action_type')}. Must be 'OPEN_TRADE'")

        for field in OPEN_TRADE_REQUIRED_FIELDS:
            if action.get(field) is None:
                self.reject_trade(action, f"Missing required field: {field}")

        if action.get("asset_class") == "EUROPEAN_OPTION":
            self.validate_option_fields(action)
        elif action.get("asset_class") == "BOND":
            self.validate_bond_fields(action)
        elif action.get("asset_class") == "IRS":
            self.validate_irs_fields(action)
        elif action.get("asset_class") == "FUTURES":
            self.validate_futures_fields(action)

        self.validate_book(action)

    def validate_book(self, action):
        """The book must exist, be active and accept the trade's asset class (EQUITY_BOOK takes no FX trades)"""
        try:
            book_id = uuid.UUID(str(action["book_id"]))
        except ValueError:
            self.reject_trade(action, f"Invalid book_id: {action['book_id']!r}")
        book = self.repository.get_book(book_id)
        if book is None:
            self.reject_trade(action, f"Book {book_id} does not exist")
        if not book["is_active"]:
            self.reject_trade(action, f"Book {book['name']} is inactive")
        if book["expected_asset_class"] != action["asset_class"]:
            self.reject_trade(action, f"Book {book['name']} accepts only {book['expected_asset_class']} trades, "
                                      f"got {action['asset_class']}")

    def validate_irs_fields(self, action):
        """Validate IRS-specific fields of an OPEN_TRADE action"""
        if action["trade_currency"] not in IRS_CURRENCIES:
            self.reject_trade(action, f"IRS currency must be one of {IRS_CURRENCIES}, got: {action['trade_currency']!r}")

        for field, curves_by_currency in IRS_CURVES.items():
            curve, allowed = action.get(field), curves_by_currency[action["trade_currency"]]
            if curve is not None and curve not in allowed:
                self.reject_trade(action, f"{field} must be one of {allowed}, got: {curve!r}")

        numeric_fields = ("notional", "fixed_rate", "maturity_years", "payments_per_year")
        for field in (*numeric_fields, "direction"):
            if action.get(field) is None:
                self.reject_trade(action, f"Missing required IRS field: {field}")

        for field in numeric_fields:
            value = action[field]
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                self.reject_trade(action, f"IRS field {field} must be a finite number, got: {value!r}")

        direction = action["direction"]
        if direction not in IRS_SIDE_BY_DIRECTION:
            self.reject_trade(action, f"Invalid direction: {direction}. Must be one of {list(IRS_SIDE_BY_DIRECTION)}")
        if action["side"] != IRS_SIDE_BY_DIRECTION[direction]:
            self.reject_trade(action, f"side {action['side']} does not match direction {direction}")

        if action["notional"] <= 0:
            self.reject_trade(action, "notional must be positive")

        if action["quantity"] != 1:
            self.reject_trade(action, f"IRS quantity must be 1 (size is set by notional), got: {action['quantity']!r}")
        trade_price = action["trade_price"]
        if (isinstance(trade_price, bool) or not isinstance(trade_price, (int, float))
                or not math.isclose(trade_price, action["fixed_rate"], abs_tol=1e-12)):
            self.reject_trade(action, f"IRS trade_price must equal fixed_rate {action['fixed_rate']}, got: {trade_price!r}")

        low, high = IRS_FIXED_RATE_RANGE
        if not low <= action["fixed_rate"] <= high:
            self.reject_trade(action, f"fixed_rate must be within [{low}, {high}] (decimal, e.g. 0.0425)")

        payments_per_year = action["payments_per_year"]
        if payments_per_year not in IRS_PAYMENTS_PER_YEAR:
            self.reject_trade(action, f"payments_per_year must be one of {IRS_PAYMENTS_PER_YEAR}")

        maturity_years = action["maturity_years"]
        if not 0 < maturity_years <= IRS_MAX_MATURITY_YEARS:
            self.reject_trade(action, f"maturity_years must be within (0, {IRS_MAX_MATURITY_YEARS}]")
        if not math.isclose(maturity_years * payments_per_year, round(maturity_years * payments_per_year)):
            self.reject_trade(action, "maturity_years * payments_per_year must be a whole number of periods")

    def validate_option_fields(self, action):
        """Validate option-specific fields of an OPEN_TRADE action"""
        for field in ["underlying_symbol", "option_type", "strike"]:
            if action.get(field) in (None, ""):
                self.reject_trade(action, f"Missing required option field: {field}")

        if action["option_type"] not in ("CALL", "PUT"):
            self.reject_trade(action, f"Invalid option_type: {action['option_type']}. Must be 'CALL' or 'PUT'")

        strike = action["strike"]
        if isinstance(strike, bool) or not isinstance(strike, (int, float)) or not math.isfinite(strike) or strike <= 0:
            self.reject_trade(action, f"strike must be a positive finite number, got: {strike!r}")

        if action.get("expiry_date") is not None:
            try:
                expiry_date = date.fromisoformat(str(action["expiry_date"]))
            except ValueError:
                self.reject_trade(action, f"expiry_date must be an ISO date (YYYY-MM-DD), got: {action['expiry_date']!r}")
            days_to_expiry = (expiry_date - datetime.now(timezone.utc).date()).days
            if not 0 <= days_to_expiry <= OPTION_MAX_EXPIRY_DAYS:
                self.reject_trade(action, f"expiry_date must be within {OPTION_MAX_EXPIRY_DAYS} days in the future")
        else:
            maturity_years = action.get("maturity_years")
            if maturity_years is None:
                self.reject_trade(action, "Missing required option field: maturity_years or expiry_date")
            if (isinstance(maturity_years, bool) or not isinstance(maturity_years, (int, float))
                    or not math.isfinite(maturity_years) or maturity_years <= 0):
                self.reject_trade(action, f"maturity_years must be a positive finite number, got: {maturity_years!r}")

        if action.get("volatility") is not None:
            vol = action["volatility"]
            if isinstance(vol, bool) or not isinstance(vol, (int, float)) or not math.isfinite(vol) or vol <= 0:
                self.reject_trade(action, f"volatility must be a positive finite number, got: {vol!r}")

        if action.get("dividend_yield") is not None:
            q = action["dividend_yield"]
            min_q, max_q = OPTION_DIVIDEND_YIELD_RANGE
            if isinstance(q, bool) or not isinstance(q, (int, float)) or not math.isfinite(q) or not min_q <= q <= max_q:
                self.reject_trade(action, f"dividend_yield must be within [{min_q}, {max_q}]")

        if action.get("contract_size") is not None:
            cs = action["contract_size"]
            if isinstance(cs, bool) or not isinstance(cs, (int, float)) or not math.isfinite(cs) or cs <= 0:
                self.reject_trade(action, f"contract_size must be a positive finite number, got: {cs!r}")

        is_live_option = action.get("source") == "MANUAL" or action.get("market_data_source") not in (None, "GENERATED")
        expected_symbol = action["underlying_symbol"] if is_live_option else option_symbol(action["underlying_symbol"])
        if action["symbol"] != expected_symbol:
            self.reject_trade(action, f"symbol {action['symbol']} does not match underlying_symbol (expected {expected_symbol})")

    def validate_bond_fields(self, action):
        """Validate bond-specific fields of an OPEN_TRADE action"""
        for field in ("maturity_years", "coupon_rate", "face_value"):
            if action.get(field) is None:
                self.reject_trade(action, f"Missing required bond field: {field}")
            value = action[field]
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                self.reject_trade(action, f"Bond field {field} must be a finite number, got: {value!r}")

        min_years, max_years = BOND_MATURITY_YEARS_RANGE
        maturity_years = action["maturity_years"]
        if not min_years <= maturity_years <= max_years or not math.isclose(maturity_years, round(maturity_years)):
            self.reject_trade(action, f"maturity_years must be a whole number within [{min_years}, {max_years}]")

        min_coupon, max_coupon = BOND_COUPON_RATE_RANGE
        if not min_coupon <= action["coupon_rate"] <= max_coupon:
            self.reject_trade(action, f"coupon_rate must be within [{min_coupon}, {max_coupon}] (decimal, e.g. 0.05)")

        if action["face_value"] <= 0:
            self.reject_trade(action, "face_value must be positive")

        payments_per_year = action.get("payments_per_year")
        if payments_per_year is not None:
            if (isinstance(payments_per_year, bool) or not isinstance(payments_per_year, (int, float))
                    or not math.isfinite(payments_per_year) or payments_per_year not in BOND_PAYMENTS_PER_YEAR):
                self.reject_trade(action, f"Bond payments_per_year must be one of {BOND_PAYMENTS_PER_YEAR}")

    def validate_futures_fields(self, action):
        """Validate equity futures fields (expiry_date, dividend_yield) of an OPEN_TRADE action"""
        for field in ("expiry_date", "dividend_yield"):
            if action.get(field) is None:
                self.reject_trade(action, f"Missing required futures field: {field}")
        value = action["dividend_yield"]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            self.reject_trade(action, f"Futures field dividend_yield must be a finite number, got: {value!r}")

        try:
            expiry_date = date.fromisoformat(str(action["expiry_date"]))
        except ValueError:
            self.reject_trade(action, f"expiry_date must be an ISO date (YYYY-MM-DD), got: {action['expiry_date']!r}")
        days_to_expiry = (expiry_date - datetime.now(timezone.utc).date()).days
        if not 0 < days_to_expiry <= FUTURES_MAX_EXPIRY_DAYS:
            self.reject_trade(action, f"expiry_date must be within {FUTURES_MAX_EXPIRY_DAYS} days in the future")

        low, high = FUTURES_DIVIDEND_YIELD_RANGE
        if not low <= action["dividend_yield"] <= high:
            self.reject_trade(action, f"dividend_yield must be within [{low}, {high}] (decimal, e.g. 0.018)")

    def validate_close_trade(self, action):
        """Validate the action data for closing a trade"""
        for field in ["action_type", "trade_id", "close_reason"]:
            if not action.get(field):
                self.reject_trade(action, f"Missing required field: {field}")

        if action.get("action_type") != "CLOSE_TRADE":
            self.reject_trade(action, f"Invalid action_type for closing trade: {action.get('action_type')}. Must be 'CLOSE_TRADE'")

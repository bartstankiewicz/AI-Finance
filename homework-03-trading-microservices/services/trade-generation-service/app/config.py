import os
import re

SERVICE_NAME = "trade-generation-service"

HOST = os.environ.get('TRADE_GENERATION_HOST', '0.0.0.0')
PORT = int(os.environ.get('TRADE_GENERATION_PORT', 8007))

STREAM_URL = os.environ.get('STREAM_URL', 'http://localhost:8001/market-data/stream')
MARKET_DATA_URL = os.environ.get('MARKET_DATA_URL', 'http://localhost:8001')
# One provider probe waits behind market-data's global API throttle (7.5 s per call)
MARKET_DATA_TIMEOUT = float(os.environ.get('MARKET_DATA_TIMEOUT', 45))
MARKET_DATA_SOURCE = os.environ.get('MARKET_DATA_SOURCE', 'GENERATED')
GET_BOOKS_URL = os.environ.get('GET_BOOKS_URL', 'http://localhost:8004/books')
GET_ACTIVE_TRADES_URL = os.environ.get('GET_ACTIVE_TRADES_URL', 'http://localhost:8006/trades?status=ACTIVE&limit=20')
TRADE_ACTION_URL = os.environ.get('TRADE_ACTION_URL', 'http://localhost:8008/trade-actions')

RECONNECTING_INTERVAL = int(os.environ.get('RECONNECTING_INTERVAL', 1))
GENERATION_INTERVAL = float(os.environ.get('GENERATION_INTERVAL', 10.0))
TRADE_OUT_PROBABILITY = float(os.environ.get('TRADE_OUT_PROBABILITY', 30.0))

# Trade tickets (manual trades): priced from the same market-data SSE stream as the backup generator
# Provider quote time older than this = STALE (market closed / EOD feed); same as market-data MARKET_CLOSED_AFTER
QUOTE_LIVE_AFTER = float(os.environ.get('QUOTE_LIVE_AFTER', 900))

TICKET_SOURCE = "MANUAL"  # Trades.source of manual trades (backup generator: GENERATED)
# Asset classes supported by manual trade tickets (spot providers + official yield-curve providers for bonds)
TICKET_ASSET_CLASSES = ("EQUITY", "BOND", "FX", "COMMODITY", "FUTURES", "EUROPEAN_OPTION", "IRS")
TICKET_SIDES = ("BUY", "SELL")
TICKET_CURRENCIES = ("PLN", "EUR", "USD")
TICKET_PROVIDERS = ("ALPHA_VANTAGE", "FINNHUB", "TWELVE_DATA")
TICKET_BOND_CURVES = {
    ("ECB", "EUR"): "EUR_YIELD",
    ("FRED", "USD"): "USD_TREASURY",
}
TICKET_BOND_PROVIDERS = ("ECB", "FRED")
BOND_MATURITY_YEARS_RANGE = (1, 50)
BOND_COUPON_RATE_RANGE = (0.0, 0.50)
BOND_PAYMENTS_PER_YEAR = (1, 2, 4, 12)
# Equity futures: underlying spot providers, quarterly expiry tenors in months
TICKET_FUTURES_PROVIDERS = ("ALPHA_VANTAGE", "FINNHUB", "TWELVE_DATA")
FUTURES_EXPIRY_MONTHS = {"3M": 3, "6M": 6, "9M": 9, "12M": 12}
FUTURES_DIVIDEND_YIELD_RANGE = (0.0, 0.20)
# Same constant as pricing-service (FuturesPnLService)
FUTURES_RISK_FREE_RATE = 0.05
# European equity options: underlying spot providers + official risk-free curves; fixed sigma, q and premium rate
TICKET_OPTION_PROVIDERS = ("ALPHA_VANTAGE", "FINNHUB", "TWELVE_DATA")
OPTION_TYPES = ("CALL", "PUT")
OPTION_EXPIRY_MONTHS = {"3M": 3, "6M": 6, "9M": 9, "12M": 12}
OPTION_VOLATILITY = 0.25       # same constant as pricing-service (OptionsPnLService)
OPTION_DIVIDEND_YIELD = 0.02   # same constant as pricing-service (OptionsPnLService)
OPTION_PREMIUM_RATE = 0.05     # fixed 5% of underlying spot per unit
OPTION_DEFAULT_CONTRACT_SIZE = 100
OPTION_RATE_CURVES = {
    "USD": "USD_TREASURY",
    "EUR": "EUR_YIELD",
    "PLN": "PLN_REFERENCE_RATE",
}
TICKET_MAX_SYMBOL_LENGTH = 32  # same limit as the market-data watchlist
TICKET_SYMBOL_PATTERN = re.compile(r"^[A-Z0-9][A-Z0-9./:_-]*$")
# Interest rate swaps: currency -> market-data curves the trader may choose (first = default term curve);
# same catalog as pricing InterestRateSwapPnLService and trade-action IRS_CURVES - change together
IRS_DISCOUNT_CURVES = {
    "USD": ("USD_TREASURY_DISCOUNT", "USD_SOFR_DISCOUNT"),
    "EUR": ("EUR_YIELD_DISCOUNT", "EUR_ESTR_DISCOUNT"),
}
IRS_FORWARD_CURVES = {
    "USD": ("USD_TREASURY_FORWARD", "USD_SOFR_FORWARD"),
    "EUR": ("EUR_YIELD_FORWARD", "EUR_ESTR_FORWARD"),
}
IRS_CURVE_PROVIDERS = {"USD": "FRED", "EUR": "ECB"}
IRS_SIDE_BY_DIRECTION = {"PAY_FIXED": "BUY", "RECEIVE_FIXED": "SELL"}
IRS_MATURITY_YEARS = (1, 2, 3, 5, 7, 10)
IRS_PAYMENTS_PER_YEAR = (1, 2, 4, 12)
IRS_FIXED_RATE_RANGE = (-0.05, 0.20)  # same as trade-action
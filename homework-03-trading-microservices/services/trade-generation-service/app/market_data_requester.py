from config import TICKET_ASSET_CLASSES, TICKET_MAX_SYMBOL_LENGTH, TICKET_SYMBOL_PATTERN


class MarketDataRequester:
    """Validate and request one-shot quotes; results arrive through the market-data SSE stream."""

    def __init__(self, market_data_client):
        self.market_data = market_data_client

    def request_quotes(self, raw):
        asset_class = str(raw.get("asset_class") or "").strip().upper()
        symbol = str(raw.get("symbol") or "").strip().upper()
        if asset_class not in TICKET_ASSET_CLASSES:
            raise ValueError(f"Invalid asset_class: {asset_class!r}. Must be one of {list(TICKET_ASSET_CLASSES)}")
        if not symbol or len(symbol) > TICKET_MAX_SYMBOL_LENGTH or not TICKET_SYMBOL_PATTERN.match(symbol):
            raise ValueError(f"Invalid symbol: {symbol!r}")
        return self.market_data.request_quotes(asset_class, symbol)

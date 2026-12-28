import json
import math
import urllib.error
import urllib.request
import threading
import time
from datetime import datetime, timezone
import structlog
from config import (
    STREAM_URL, MARKET_DATA_URL, MARKET_DATA_TIMEOUT, RECONNECTING_INTERVAL, MARKET_DATA_SOURCE,
    OPTION_RATE_CURVES, QUOTE_LIVE_AFTER, TICKET_PROVIDERS, TICKET_BOND_CURVES,
)
from shared.trading_shared.audit import log_audit_error, AuditEventType

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
urllib.request.install_opener(opener)

LIVE = "LIVE"
STALE = "STALE"
NO_QUOTE = "NO_QUOTE"

TENOR_UNITS = {"D": 1 / 365, "W": 1 / 52, "M": 1 / 12, "Y": 1.0}


def tenor_to_years(tenor):
    return float(tenor[:-1]) * TENOR_UNITS[tenor[-1].upper()]


def interpolate_rate(curve_points, target_years):
    """Linear interpolation over points sorted by tenor_years; None outside the curve (same as pricing PnLService)"""
    previous = None
    for point in curve_points:
        if point["tenor_years"] == target_years:
            return point["rate"]
        if point["tenor_years"] > target_years:
            if previous is None:
                return None
            weight = (target_years - previous["tenor_years"]) / (point["tenor_years"] - previous["tenor_years"])
            return previous["rate"] + weight * (point["rate"] - previous["rate"])
        previous = point
    return None


def bond_curve_rate(curve_points, target_years):
    """Curve yield at target_years: exact, linearly interpolated, or flat-extrapolated at curve ends"""
    if not curve_points:
        return None
    if target_years <= curve_points[0]["tenor_years"]:
        return curve_points[0]["rate"]
    if target_years >= curve_points[-1]["tenor_years"]:
        return curve_points[-1]["rate"]
    for point in curve_points:
        if math.isclose(point["tenor_years"], target_years, abs_tol=1e-9):
            return point["rate"]
    return interpolate_rate(curve_points, target_years)


class MarketDataUnavailable(Exception):
    """The market-data stream is disconnected, so no quote can be trusted"""


class MarketDataClient:
    def __init__(self, live_after=QUOTE_LIVE_AFTER, ticket_sources=TICKET_PROVIDERS):
        self.lock = threading.Lock()
        self.connection_status = "DISCONNECTED"
        self.received_event_id = 0
        self.cache = {}          # symbol -> last GENERATED tick (backup random generator)
        self.quotes = {}         # (source, asset_class, symbol) -> last live provider tick (trade tickets)
        self.curves = {}
        self.curve_points = {}   # (curve_name, tenor) -> last CURVE_POINT event (bond tickets)
        self.live_after = live_after
        self.ticket_sources = frozenset(ticket_sources)
        self.log = structlog.get_logger()

    def start(self):
        """Start streaming thread"""
        threading.Thread(target=self.connect_to_market_data_stream, daemon=True).start()

    def log_stream_disconnected(self):
        """STREAM_ERROR goes to AuditLogs (via the log file); entity_id/entity_type are always the same here"""
        log_audit_error(self.log, AuditEventType.STREAM_ERROR, "Market data stream disconnected",
                        entity_type="Stream", entity_id=STREAM_URL)

    def connect_to_market_data_stream(self):
        """Connect to the market data stream and read events"""
        while True:
            try:
                request = urllib.request.Request(STREAM_URL, headers={'Accept': 'text/event-stream'})
                with urllib.request.urlopen(request, timeout=None) as response:
                    with self.lock:
                        previous_status = self.connection_status
                        self.connection_status = "CONNECTED"
                    self.log.info("connected_to_market_data_stream", status=self.connection_status)
                    if previous_status != "CONNECTED":
                        self.log.info("market_data_stream_connected", entity_type="Stream", entity_id=STREAM_URL)
                    self.read_events(response)
            except Exception:
                self.log.warning("error_connecting_to_market_data_stream")
            finally:
                with self.lock:
                    previous_status = self.connection_status
                    self.connection_status = "DISCONNECTED"
                if previous_status != "DISCONNECTED":
                    self.log_stream_disconnected()
            time.sleep(RECONNECTING_INTERVAL)

    def read_events(self, received_data):
        """Reading events from market data stream and updating cache"""
        for line in received_data:
            line = line.decode('utf-8').strip()
            if not line.startswith('data: '):
                continue
            data = json.loads(line[6:])
            if data.get("event_type") == "CURVE":
                with self.lock:
                    self.curves[data["curve_name"]] = data
                continue
            if data.get("event_type") == "CURVE_POINT":
                curve_name = data.get("curve_name")
                tenor = data.get("tenor")
                if curve_name and tenor:
                    with self.lock:
                        self.curve_points[(curve_name, tenor)] = data
                continue
            symbol = data.get("symbol")
            if not symbol:
                continue
            source = data.setdefault("source", MARKET_DATA_SOURCE)
            if source == MARKET_DATA_SOURCE:
                with self.lock:
                    self.cache[symbol] = data
            elif source in self.ticket_sources and data.get("timestamp") and data.get("asset_class"):
                with self.lock:
                    self.quotes[(source, data["asset_class"], symbol)] = data

    def get_price(self, asset_description):
        """Get latest price for asset_description = (asset_class, symbol)"""
        _, symbol = asset_description
        with self.lock:
            return self.cache.get(symbol)

    def get_quote(self, source, asset_class, symbol):
        """Latest provider quote for a manual trade ticket: {source, asset_class, symbol, status, ...}"""
        with self.lock:
            connected = self.connection_status == "CONNECTED"
            tick = self.quotes.get((source, asset_class, symbol))
        if not connected:
            raise MarketDataUnavailable("market data stream is disconnected")
        if tick is None:
            return {"source": source, "asset_class": asset_class, "symbol": symbol, "status": NO_QUOTE,
                    "error": "the provider has not quoted it yet - get quotes first"}

        age = (datetime.now(timezone.utc) - datetime.fromisoformat(tick["timestamp"])).total_seconds()
        stale = age > self.live_after
        return {
            "source": source,
            "asset_class": asset_class,
            "symbol": symbol,
            "status": STALE if stale else LIVE,
            "error": f"quote is {int(age // 60)} min old - market closed or delayed feed" if stale else None,
            "spot": tick.get("spot"),
            "currency": tick.get("currency"),
            "timestamp": tick["timestamp"],
            "received_at": tick.get("received_at"),
        }

    def get_curve(self, curve_name):
        """Get latest curve by name, e.g. USD_DISCOUNT"""
        with self.lock:
            return self.curves.get(curve_name)

    def get_bond_quote(self, source, currency, maturity_years, payments_per_year=1):
        """Curve yields for each cash-flow period up to maturity (interpolated inside, flat-extrapolated at ends):
        {source, asset_class, currency, yields, yield (at maturity), status, ...}"""
        tenor = f"{maturity_years}Y"
        total_periods = maturity_years * payments_per_year
        with self.lock:
            connected = self.connection_status == "CONNECTED"
            curve_name = TICKET_BOND_CURVES.get((source, currency))
            points = [p for (name, _), p in self.curve_points.items() if name == curve_name and p.get("rate") is not None]
        if not connected:
            raise MarketDataUnavailable("market data stream is disconnected")
        if not curve_name:
            return {"source": source, "asset_class": "BOND", "currency": currency, "tenor": tenor,
                    "status": NO_QUOTE, "error": f"{source} does not publish a yield curve for {currency}"}
        curve = sorted(({"tenor_years": tenor_to_years(p["tenor"]), "rate": p["rate"]} for p in points),
                       key=lambda p: p["tenor_years"])
        yields = [bond_curve_rate(curve, period / payments_per_year) for period in range(1, total_periods + 1)]
        if not points or None in yields:
            return {"source": source, "asset_class": "BOND", "currency": currency, "curve_name": curve_name,
                    "tenor": tenor, "status": NO_QUOTE,
                    "error": f"no {source} {currency} yield curve data yet - refresh curves"}
        latest = max(points, key=lambda p: p.get("received_at") or "")
        return {
            "source": source,
            "asset_class": "BOND",
            "currency": currency,
            "curve_name": curve_name,
            "tenor": tenor,
            "yields": yields,
            "yield": yields[-1],
            "as_of_date": latest.get("as_of_date"),
            "timestamp": latest.get("received_at"),
            "received_at": latest.get("received_at"),
            "status": LIVE,
            "error": None,
        }

    def get_irs_curves_quote(self, currency, curve_names):
        """Availability of the chosen discount / forward CURVE events: LIVE when both were received;
        timestamp = latest received_at, as_of_dates per curve"""
        with self.lock:
            connected = self.connection_status == "CONNECTED"
            curves = {name: self.curves.get(name) for name in curve_names}
        if not connected:
            raise MarketDataUnavailable("market data stream is disconnected")
        missing = [name for name, curve in curves.items() if not curve]
        if missing:
            return {"asset_class": "IRS", "currency": currency, "status": NO_QUOTE,
                    "error": f"no data for {', '.join(missing)} yet - refresh curves"}
        latest = max(curve.get("received_at") or "" for curve in curves.values()) or None
        return {
            "asset_class": "IRS",
            "currency": currency,
            "status": LIVE,
            "error": None,
            "as_of_dates": {name: curve.get("as_of_date") for name, curve in curves.items()},
            "timestamp": latest,
            "received_at": latest,
        }

    def get_option_risk_free_rate(self, currency, time_years):
        """Continuous risk-free rate ln(1 + z) from CURVE_POINT cache for the option currency, or None if unavailable"""
        curve_name = OPTION_RATE_CURVES.get(currency)
        if not curve_name:
            return None
        with self.lock:
            points = [p for (name, _), p in self.curve_points.items() if name == curve_name and p.get("rate") is not None]
        if not points:
            return None
        curve = sorted(({"tenor_years": tenor_to_years(p["tenor"]), "rate": p["rate"]} for p in points),
                       key=lambda p: p["tenor_years"])
        if len(curve) == 1 or time_years <= curve[0]["tenor_years"]:
            zero_yield = curve[0]["rate"]
        else:
            zero_yield = interpolate_rate(curve, time_years)
        return math.log(1 + zero_yield) if zero_yield is not None else None

    def request_quotes(self, asset_class, symbol, sources=TICKET_PROVIDERS):
        """Ask market-data-service to probe one symbol per source (no watchlist change); ticks arrive over SSE"""
        url = f"{MARKET_DATA_URL}/market-data/watchlist/check"
        results = []
        for source in sources:
            body = json.dumps({"asset_class": asset_class, "symbol": symbol, "source": source}).encode("utf-8")
            request = urllib.request.Request(url, data=body, method="POST",
                                             headers={"Content-Type": "application/json"})
            try:
                with opener.open(request, timeout=MARKET_DATA_TIMEOUT):
                    results.append({"source": source, "status": "OK", "error": None})
            except urllib.error.HTTPError as exc:
                try:
                    detail = json.loads(exc.read().decode("utf-8")).get("error")
                except ValueError:
                    detail = None
                results.append({"source": source, "status": "ERROR", "error": detail or f"HTTP {exc.code}"})
            except (urllib.error.URLError, TimeoutError) as exc:
                results.append({"source": source, "status": "ERROR", "error": f"Market data service unavailable: {exc}"})
        return results

import math

from bottle import Bottle, request, response

IRS_PAYMENTS_PER_YEAR = (1, 2, 4, 12)
IRS_MAX_MATURITY_YEARS = 30


class PricingServiceApi(Bottle):
    def __init__(self, publisher, valuation_engine, book_metrics, irs_service):
        super().__init__()
        self.publisher = publisher
        self.valuation_engine = valuation_engine
        self.book_metrics = book_metrics
        self.irs_service = irs_service
        self.route('/health', method='GET', callback=self.health)
        self.route('/valuations', method='GET', callback=self.valuations)
        self.route('/valuations/<trade_id>', method='GET', callback=self.valuations_by_trade)
        self.route('/book-metrics', method='GET', callback=self.book_metrics_snapshot)
        self.route('/valuation-stream', method='GET', callback=self.valuation_stream)
        self.route('/irs/quote', method='GET', callback=self.irs_quote)

    def health(self):
        """Health check requested"""
        health_status = {
            "service": "pricing-service",
            "status": "UP",
            "market_data_stream": self.valuation_engine.get_market_data_status(),
        }
        return health_status

    def valuations(self):
        """Get the latest valuations (newest first); optional ?limit=N"""
        valuations = self.valuation_engine.get_all_valuations()
        limit = request.query.get("limit")
        if limit is None:
            return {"valuations": valuations}
        if not limit.isdigit():
            response.status = 400
            return {"error": "limit must be a non-negative integer"}
        return {"valuations": valuations[:int(limit)]}

    def valuations_by_trade(self, trade_id):
        """Get valuations for a specific trade_id"""
        return {"valuations": self.valuation_engine.get_valuation_by_trade_id(trade_id)}

    def book_metrics_snapshot(self):
        """Rolling alpha / beta per book against the benchmark"""
        return self.book_metrics.snapshot()

    def valuation_stream(self):
        """Stream requested"""
        response.content_type = "text/event-stream"
        response.set_header("Cache-Control", "no-cache")
        return self.publisher.stream_events()

    def irs_quote(self):
        """Indicative par rate and leg PVs of a new swap on the current curves; without fixed_rate the swap is at par"""
        query = request.query
        try:
            currency = query.get("currency", "").upper()
            default_discount = self.irs_service.DISCOUNT_CURVES.get(currency, (None,))[0]
            default_forward = self.irs_service.FORWARD_CURVES.get(currency, (None,))[0]
            maturity_years = self._number(query, "maturity_years")
            payments_per_year = int(self._number(query, "payments_per_year"))
            notional = self._number(query, "notional", 1.0)
            fixed_rate = self._number(query, "fixed_rate", None)
            direction = query.get("direction", "PAY_FIXED").upper()
            if payments_per_year not in IRS_PAYMENTS_PER_YEAR:
                raise ValueError(f"payments_per_year must be one of {IRS_PAYMENTS_PER_YEAR}")
            if not 0 < maturity_years <= IRS_MAX_MATURITY_YEARS:
                raise ValueError(f"maturity_years must be within (0, {IRS_MAX_MATURITY_YEARS}]")
            if not math.isclose(maturity_years * payments_per_year, round(maturity_years * payments_per_year)):
                raise ValueError("maturity_years * payments_per_year must be a whole number of periods")
            if notional <= 0:
                raise ValueError("notional must be positive")
            return self.irs_service.indicative_quote(
                currency,
                query.get("discount_curve") or default_discount,
                query.get("forward_curve") or default_forward,
                maturity_years, payments_per_year, notional, fixed_rate, direction,
            )
        except LookupError as e:
            response.status = 404
            return {"error": str(e)}
        except ValueError as e:
            response.status = 400
            return {"error": str(e)}

    @staticmethod
    def _number(query, name, default=ValueError):
        """Finite float query parameter; missing -> default (ValueError = required)"""
        raw = query.get(name)
        if raw in (None, ""):
            if default is ValueError:
                raise ValueError(f"{name} is required")
            return default
        value = float(raw)
        if not math.isfinite(value):
            raise ValueError(f"{name} must be a finite number")
        return value


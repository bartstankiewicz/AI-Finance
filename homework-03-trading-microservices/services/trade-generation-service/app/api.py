from bottle import Bottle, request, response
import structlog

from ticket import TradeTicketUnavailable
from trade_closer import TradeCloseUnavailable


class TradeGeneratorApi(Bottle):
    def __init__(self, action_client, publisher, ticket_service, market_data_requester, close_service):
        super().__init__()
        self.generation_status = action_client
        self.publisher = publisher
        self.ticket_service = ticket_service
        self.market_data_requester = market_data_requester
        self.close_service = close_service
        self.log = structlog.get_logger()
        self.route('/health', method='GET', callback=self.health)
        self.route('/generate-once', method='POST', callback=self.generate_once)
        self.route('/start', method='POST', callback=self.start)
        self.route('/stop', method='POST', callback=self.stop)
        self.route('/status', method='GET', callback=self.status)
        self.route('/configs', method='GET', callback=self.get_configs)
        self.route('/configs', method='POST', callback=self.configs)
        self.route('/actions/stream', method='GET', callback=self.actions_stream)
        self.route('/trade-tickets', method='POST', callback=self.trade_ticket)
        self.route('/trade-tickets/options', method='GET', callback=self.trade_ticket_options)
        self.route('/trades/<trade_id>/close', method='POST', callback=self.close_trade)
        self.route('/market-data/quotes', method='POST', callback=self.request_market_data_quotes)

    def health(self):
        """Health check requested"""
        health_status = {
            "service": "trade-generation-service",
            "status": "UP"
        }
        return health_status

    def generate_once(self):
        """Generate a single trade"""
        self.generation_status.generate_once()
        return {"message": "Trade generation once requested"}

    def start(self):
        """Start generating trades continuously"""
        self.generation_status.start()
        return {"message": "Trade generation started"}

    def stop(self):
        """Stop generating trades continuously"""
        self.generation_status.stop()
        return {"message": "Trade generation stopped"}

    def status(self):
        """Get the current status of the trade generation service"""
        status = {
            "service": "trade-generation-service",
            "status": "running" if self.generation_status.is_running() else "stopped"
        }
        return status

    def get_configs(self):
        """Get the current trade generation configurations"""
        return {"configs": self.generation_status.get_configs()}

    def configs(self):
        """Update the trade generation service configurations"""
        config_data = request.json
        if not isinstance(config_data, dict):
            response.status = 400
            return {"error": "Request body must be a JSON object"}
        try:
            configs = self.generation_status.update_configs(config_data)
        except ValueError as e:
            response.status = 400
            return {"error": str(e)}
        return {"message": "Trade generation service configurations updated", "configs": configs}

    def actions_stream(self):
        """SSE stream of pushed trade actions with their outcome"""
        response.content_type = "text/event-stream"
        response.set_header("Cache-Control", "no-cache")
        return self.publisher.stream_events()

    def trade_ticket(self):
        """Manual trade ticket: validated synchronously, priced from live SSE quote, pushed to trade-action-service"""
        ticket = request.json
        if not isinstance(ticket, dict):
            self.log.warning("trade_ticket_invalid_body")
            response.status = 400
            return {"error": "Request body must be a JSON object"}
        try:
            result = self.ticket_service.submit(ticket)
        except TradeTicketUnavailable as e:
            response.status = 503
            return {"error": str(e)}
        except ValueError as e:
            response.status = 400
            return {"error": str(e)}
        response.status = 202
        return {"message": "Trade ticket accepted", **result}

    def trade_ticket_options(self):
        """Choices accepted by POST /trade-tickets"""
        return self.ticket_service.options()

    def close_trade(self, trade_id):
        """Manual close of an ACTIVE trade: validated against blotter, CLOSE_TRADE pushed to trade-action-service"""
        try:
            result = self.close_service.close(trade_id)
        except TradeCloseUnavailable as e:
            response.status = 503
            return {"error": str(e)}
        except ValueError as e:
            response.status = 400
            return {"error": str(e)}
        response.status = 202
        return {"message": "Trade close accepted", **result}

    def request_market_data_quotes(self):
        """Request one-shot provider quotes (no watchlist change); ticks arrive over the market-data SSE stream"""
        body = request.json
        if not isinstance(body, dict):
            response.status = 400
            return {"error": "Request body must be a JSON object"}
        try:
            return {"results": self.market_data_requester.request_quotes(body)}
        except ValueError as e:
            response.status = 400
            return {"error": str(e)}
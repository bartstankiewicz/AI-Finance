import uuid
from datetime import datetime, timezone

import structlog

from action_client import TradeActionUnavailable
from blotter_client import BlotterUnavailable
from config import TICKET_SOURCE
from shared.trading_shared.audit import AuditEventType, log_audit_error

MANUAL_CLOSE_REASON = "USER_CLOSE"


class TradeCloseUnavailable(ValueError):
    """A downstream dependency (blotter, trade-action) is unavailable: HTTP 503, still audited"""


class TradeCloseService:
    """Manual close: the trade must be ACTIVE in blotter -> CLOSE_TRADE without close_price (pricing settles at the market price)"""

    def __init__(self, blotter_client, action_client):
        self.blotter_client = blotter_client
        self.action_client = action_client
        self.log = structlog.get_logger()

    def close(self, trade_id):
        """Validate synchronously and push CLOSE_TRADE; the worker outcome is read via GET /trade-actions/<client_request_id>"""
        try:
            trade_id = str(uuid.UUID(str(trade_id)))
        except ValueError:
            self._reject(trade_id, f"Invalid trade_id: {trade_id!r}")
        try:
            trade = self.blotter_client.get_trade(trade_id)
        except BlotterUnavailable as exc:
            self._reject(trade_id, str(exc), TradeCloseUnavailable)
        if trade is None:
            self._reject(trade_id, f"Trade {trade_id} does not exist")
        if trade.get("status") != "ACTIVE":
            self._reject(trade_id, f"Trade {trade_id} is {trade.get('status')}, only ACTIVE trades can be closed")

        action = {
            "action_type": "CLOSE_TRADE",
            "client_request_id": f"close-{uuid.uuid4()}",
            "trade_id": trade_id,
            "close_reason": MANUAL_CLOSE_REASON,
            "close_price": None,
            "closed_at": datetime.now(timezone.utc).isoformat(),
            "source": TICKET_SOURCE,
        }
        try:
            self.action_client.submit_action(action)
        except TradeActionUnavailable as exc:
            self._reject(trade_id, str(exc), TradeCloseUnavailable)
        self.log.info("trade_close_submitted", entity_type="Trade", entity_id=trade_id, symbol=trade.get("symbol"))
        return {key: action[key] for key in ("client_request_id", "trade_id", "close_reason", "closed_at")}

    def _reject(self, trade_id, message, error_cls=ValueError):
        log_audit_error(
            self.log,
            AuditEventType.TRADE_REJECTED,
            message,
            entity_type="Trade",
            entity_id=str(trade_id),
            action={"action_type": "CLOSE_TRADE", "trade_id": str(trade_id)},
        )
        raise error_cls(message)

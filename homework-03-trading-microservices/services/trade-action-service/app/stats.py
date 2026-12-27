import threading
import time
from collections import Counter, OrderedDict, deque
from datetime import datetime, timezone

RECENT_LIMIT = 20
OUTCOME_LOOKUP_LIMIT = 1000  # results kept for GET /trade-actions/<client_request_id>, oldest evicted first
THROUGHPUT_WINDOW_S = 60
DB_WRITE_OUTCOMES = ("OPENED", "CLOSED")


def _utcnow():
    return datetime.now(timezone.utc).isoformat()


class ProcessingStats:
    """In-memory worker metrics (reset on restart); written by the worker, read by HTTP threads"""

    def __init__(self):
        self._lock = threading.Lock()
        self._started_at = _utcnow()
        self._outcomes = Counter()
        self._total_processing_ms = 0.0
        self._max_processing_ms = 0.0
        self._total_wait_ms = 0.0
        self._last_db_write_at = None
        self._finished_at = deque()
        self._recent_actions = deque(maxlen=RECENT_LIMIT)
        self._recent_rejections = deque(maxlen=RECENT_LIMIT)
        self._by_request = OrderedDict()

    def record(self, action, outcome, wait_ms, processing_ms, message=None, symbol=None, trade_id=None):
        now = time.perf_counter()
        payload = action if isinstance(action, dict) else {}
        entry = {
            **payload,
            "finished_at": _utcnow(),
            "action_type": payload.get("action_type"),
            "entity_id": payload.get("trade_id") or payload.get("client_request_id"),
            "trade_id": trade_id or payload.get("trade_id"),
            "symbol": symbol or payload.get("symbol") or payload.get("underlying_symbol"),
            "outcome": outcome,
            "wait_ms": round(wait_ms, 2),
            "processing_ms": round(processing_ms, 2),
            "message": message,
        }
        with self._lock:
            self._outcomes[outcome] += 1
            entry["seq"] = sum(self._outcomes.values())
            self._total_processing_ms += processing_ms
            self._max_processing_ms = max(self._max_processing_ms, processing_ms)
            self._total_wait_ms += wait_ms
            if outcome in DB_WRITE_OUTCOMES:
                self._last_db_write_at = entry["finished_at"]
            self._finished_at.append(now)
            self._trim_window(now)
            self._recent_actions.appendleft(entry)
            if outcome in ("REJECTED", "ERROR"):
                self._recent_rejections.appendleft(entry)
            request_id = payload.get("client_request_id")
            if request_id:
                self._by_request[request_id] = entry
                self._by_request.move_to_end(request_id)
                if len(self._by_request) > OUTCOME_LOOKUP_LIMIT:
                    self._by_request.popitem(last=False)

    def outcome(self, client_request_id):
        """Processed entry of an action by its client_request_id, or None (still queued, unknown or evicted)"""
        with self._lock:
            return self._by_request.get(client_request_id)

    def _trim_window(self, now):
        while self._finished_at and now - self._finished_at[0] > THROUGHPUT_WINDOW_S:
            self._finished_at.popleft()

    def snapshot(self, queue_size):
        with self._lock:
            self._trim_window(time.perf_counter())
            processed = sum(self._outcomes.values())
            return {
                "started_at": self._started_at,
                "queue_size": queue_size,
                "processed": processed,
                "db_writes": sum(self._outcomes[o] for o in DB_WRITE_OUTCOMES),
                "rejected": self._outcomes["REJECTED"],
                "errors": self._outcomes["ERROR"],
                "outcomes": dict(self._outcomes),
                "throughput_per_min": len(self._finished_at) * 60 / THROUGHPUT_WINDOW_S,
                "avg_processing_ms": round(self._total_processing_ms / processed, 2) if processed else None,
                "max_processing_ms": round(self._max_processing_ms, 2) if processed else None,
                "avg_wait_ms": round(self._total_wait_ms / processed, 2) if processed else None,
                "last_db_write_at": self._last_db_write_at,
                "recent_actions": list(self._recent_actions),
                "recent_rejections": list(self._recent_rejections),
            }

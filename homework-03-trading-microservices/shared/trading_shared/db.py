import os
import threading

import structlog
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker

DATABASE_URL = os.environ.get(
    "DATABASE_URL",
    "postgresql+psycopg://trading:trading@localhost:5432/trading"
)
DB_CONNECT_TIMEOUT = int(os.environ.get("DB_CONNECT_TIMEOUT", 3))
DB_STARTUP_RETRY_INTERVAL = float(os.environ.get("DB_STARTUP_RETRY_INTERVAL", 2.0))

_connect_args = {"connect_timeout": DB_CONNECT_TIMEOUT} if DATABASE_URL.startswith("postgresql") else {}

engine = create_engine(
    DATABASE_URL,
    pool_pre_ping=True,
    connect_args=_connect_args,
)
SessionFactory = sessionmaker(bind=engine)


def wait_for_db(stop=None, interval=DB_STARTUP_RETRY_INTERVAL):
    """Block startup until Postgres accepts connections instead of crashing into Docker restart backoff"""
    log = structlog.get_logger()
    wait = stop.wait if stop is not None else threading.Event().wait
    attempt = 0
    while stop is None or not stop.is_set():
        try:
            with engine.connect() as conn:
                conn.execute(text("SELECT 1"))
            if attempt:
                log.info("db_connected", attempts=attempt + 1)
            return True
        except Exception as exc:
            attempt += 1
            log.warning("db_unavailable_retrying", attempt=attempt, retry_in_seconds=interval, error=str(exc))
            wait(interval)
    return False

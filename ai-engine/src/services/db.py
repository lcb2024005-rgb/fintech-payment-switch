# =============================================================================
# PostgreSQL Database Service
# =============================================================================
# Manages an async connection pool for updating transaction records
# after fraud scoring. Uses Psycopg 3 (async) with connection pooling.
# =============================================================================

import logging
from typing import Optional

from psycopg_pool import AsyncConnectionPool

from ..config import settings

logger = logging.getLogger(__name__)

# Module-level pool reference
_pool: Optional[AsyncConnectionPool] = None


async def init_pool() -> None:
    """Initialize the async PostgreSQL connection pool."""
    global _pool
    if _pool is not None:
        return

    _pool = AsyncConnectionPool(
        conninfo=settings.database_url,
        min_size=2,
        max_size=10,
        open=False,
    )
    await _pool.open()
    logger.info("PostgreSQL connection pool initialized")


async def close_pool() -> None:
    """Close the async PostgreSQL connection pool."""
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None
        logger.info("PostgreSQL connection pool closed")


async def pending_payment(payment_id: str):
    """Redis carries only an identifier. Score the ledger's canonical inputs."""
    from ..schemas.transaction import TransactionInput

    async with _pool.connection() as conn:
        result = await conn.execute(
            """SELECT sender_id, recipient_id, amount, currency, host(ip_address),
                      extract(epoch FROM created_at)*1000
               FROM ledger_entries WHERE payment_id=%s AND type='payment'
                 AND metadata->>'flow'='v2' AND status='pending'""", (payment_id,))
        row = await result.fetchone()
    if not row:
        return None
    return TransactionInput(payment_id=payment_id, user_id=str(row[0]),
                            recipient_id=str(row[1]), amount=float(row[2]),
                            currency=row[3], ip=row[4] or "unknown", timestamp=float(row[5]))


async def update_transaction_status(payment_id: str, status: str, fraud_score: float) -> bool:
    """Commit a single decision and any follow-up work before acknowledging Redis."""
    if status not in ("approved", "blocked") or not 0 <= fraud_score <= 1:
        raise ValueError("Invalid fraud decision")
    async with _pool.connection() as conn:
        result = await conn.execute(
            """UPDATE ledger_entries SET status=%s, fraud_score=%s
               WHERE payment_id=%s AND type='payment' AND metadata->>'flow'='v2'
                 AND status='pending' RETURNING payment_id""",
            (status, round(fraud_score, 3), payment_id))
        if not await result.fetchone():
            return False  # concurrent delivery already decided the payment
        if status == "approved":
            await conn.execute(
                """INSERT INTO outbox_events(event_type,payload)
                   VALUES ('charge', jsonb_build_object('paymentId', %s::text))""",
                (payment_id,))
    return True


async def healthy() -> bool:
    try:
        async with _pool.connection(timeout=2) as conn:
            await conn.execute("SELECT 1")
        return True
    except Exception:
        return False

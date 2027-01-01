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
from ..tracing import current_parent

logger = logging.getLogger(__name__)

# Module-level pool reference
_pool: Optional[AsyncConnectionPool] = None

# A delayed delivery can land between already approved payments. All amounts
# are positive, so check each possible right endpoint from the candidate on.
# PostgreSQL timestamps have microsecond precision. RANGE includes both ends,
# so subtract one tick to keep the lower edge of (end - 1 hour, end] open.
HOURLY_LIMIT_SQL = """
    WITH candidate AS (
        SELECT sender_id, created_at, amount
        FROM ledger_entries
        WHERE payment_id=%s AND status='pending' AND type='payment' AND metadata->>'flow'='v2'
    ), nearby AS (
        SELECT e.created_at, e.amount
        FROM candidate p JOIN ledger_entries e ON e.sender_id=p.sender_id
        WHERE e.type='payment' AND e.metadata->>'flow'='v2'
          AND e.status IN ('approved','processing','completed','settled')
          AND e.created_at > p.created_at - interval '1 hour'
          AND e.created_at < p.created_at + interval '1 hour'
        UNION ALL
        SELECT created_at, amount FROM candidate
    ), windows AS (
        SELECT created_at, sum(amount) OVER w AS total, count(*) OVER w AS payments
        FROM nearby
        WINDOW w AS (ORDER BY created_at RANGE BETWEEN
                     (interval '1 hour' - interval '1 microsecond') PRECEDING AND CURRENT ROW)
    )
    SELECT 1 FROM windows w CROSS JOIN candidate p
    WHERE w.created_at >= p.created_at AND w.payments > 1 AND w.total > %s
    LIMIT 1
"""


async def init_pool() -> None:
    """Initialize the async PostgreSQL connection pool."""
    global _pool
    if _pool is not None:
        return

    _pool = AsyncConnectionPool(
        conninfo=settings.database_url,
        # Lookups and health probes are single statements. Decisions open
        # their own transaction to keep the sender lock until commit.
        kwargs={"autocommit": True},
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


async def update_transaction_status(payment_id: str, status: str, fraud_score: float) -> Optional[str]:
    """Commit a single decision and any follow-up work before acknowledging Redis.

    Returns the recorded status, or None if another delivery already decided the
    payment. An approval becomes a block when it would take the sender past the
    hourly limit. Scoring sees one payment at a time, so it cannot notice a large
    transfer that was split into parts.
    """
    if status not in ("approved", "blocked") or not 0 <= fraud_score <= 1:
        raise ValueError("Invalid fraud decision")
    reason = "fraud_score" if status == "blocked" else None
    async with _pool.connection() as conn, conn.transaction():
        if status == "approved" and settings.hourly_send_limit > 0:
            # Decide one payment per sender at a time, or parallel workers could each
            # approve a part without seeing the other. The next statement gets a
            # fresh snapshot, so it includes decisions committed during the wait.
            await conn.execute(
                """SELECT 1 FROM wallets WHERE user_id=(
                     SELECT sender_id FROM ledger_entries WHERE payment_id=%s) FOR UPDATE""",
                (payment_id,))
            result = await conn.execute(HOURLY_LIMIT_SQL, (payment_id, settings.hourly_send_limit))
            if await result.fetchone():
                status, reason = "blocked", "hourly_limit"
        # Only the row that won the pending transition can create a charge.
        result = await conn.execute(
            """WITH decided AS (
                 UPDATE ledger_entries SET status=%s, fraud_score=%s,
                   metadata=metadata || jsonb_strip_nulls(jsonb_build_object('blockReason', %s::text))
                 WHERE payment_id=%s AND type='payment' AND metadata->>'flow'='v2'
                   AND status='pending' RETURNING payment_id, status
               ), queued AS (
                 INSERT INTO outbox_events(event_type,payload)
                 SELECT 'charge', jsonb_strip_nulls(jsonb_build_object(
                   'paymentId', payment_id::text, 'traceparent', %s::text))
                 FROM decided WHERE status='approved'
               ) SELECT status FROM decided""",
            (status, round(fraud_score, 3), reason, payment_id, current_parent()))
        row = await result.fetchone()
    return row[0] if row else None


async def healthy() -> bool:
    try:
        async with _pool.connection(timeout=2) as conn:
            await conn.execute("SELECT 1")
        return True
    except Exception:
        return False

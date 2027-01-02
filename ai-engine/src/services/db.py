# =============================================================================
# PostgreSQL Database Service
# =============================================================================
# Manages an async connection pool for updating transaction records
# after fraud scoring. Uses Psycopg 3 (async) with connection pooling.
# =============================================================================

import logging
from typing import Optional

import psycopg
from psycopg_pool import AsyncConnectionPool, PoolTimeout

from ..config import settings
from ..tracing import current_parent

logger = logging.getLogger(__name__)

# Module-level pool reference
_pool: Optional[AsyncConnectionPool] = None

# A delayed delivery can land between already approved payments. All amounts
# are positive, so check each possible right endpoint from the candidate on.
# PostgreSQL timestamps have microsecond precision. RANGE includes both ends,
# so subtract one tick to keep the lower edge of (end - 1 hour, end] open.
#
# Cost must not depend on other senders, even before the first ANALYZE. Looking up
# the candidate by ID alone rules out the partial status indexes, and comparing
# with single values instead of a join always searches the index by sender.
HOURLY_LIMIT_SQL = """
    WITH candidate AS MATERIALIZED (
        SELECT sender_id, created_at, amount FROM ledger_entries WHERE payment_id=%(id)s
    ), nearby AS (
        SELECT e.created_at, e.amount
        FROM ledger_entries e
        WHERE e.sender_id=(SELECT sender_id FROM candidate) AND e.type='payment' AND e.metadata->>'flow'='v2'
          AND e.status IN ('approved','processing','completed','settled')
          AND e.created_at > (SELECT created_at FROM candidate) - interval '1 hour'
          AND e.created_at < (SELECT created_at FROM candidate) + interval '1 hour'
        UNION ALL
        SELECT created_at, amount FROM candidate
    ), windows AS (
        SELECT created_at, sum(amount) OVER w AS total, count(*) OVER w AS payments
        FROM nearby
        WINDOW w AS (ORDER BY created_at RANGE BETWEEN
                     (interval '1 hour' - interval '1 microsecond') PRECEDING AND CURRENT ROW)
    )
    SELECT 1 FROM windows w CROSS JOIN candidate p
    WHERE w.created_at >= p.created_at AND w.payments > 1 AND w.total > %(limit)s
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
        # Plan every statement. A prepared plan chosen while the tables were small
        # survives their growth and can scan every sender's payments per decision.
        kwargs={"autocommit": True, "prepare_threshold": None},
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


async def pending_payments(payment_ids: list[str]) -> dict:
    """Redis carries only identifiers. Score the ledger's canonical inputs."""
    from ..schemas.transaction import TransactionInput

    async with _pool.connection() as conn:
        result = await conn.execute(
            """SELECT sender_id, recipient_id, amount, currency, host(ip_address),
                      extract(epoch FROM created_at)*1000, payment_id
               FROM ledger_entries WHERE payment_id=ANY(%s::uuid[]) AND type='payment'
                 AND metadata->>'flow'='v2' AND status='pending'""", (payment_ids,))
        rows = await result.fetchall()
    return {str(row[6]): TransactionInput(
        payment_id=str(row[6]), user_id=str(row[0]), recipient_id=str(row[1]), amount=float(row[2]),
        currency=row[3], ip=row[4] or "unknown", timestamp=float(row[5])) for row in rows}


async def pending_payment(payment_id: str):
    return (await pending_payments([payment_id])).get(payment_id)


# Only the row that won the pending transition can create a charge. An approval
# becomes a block when it would take the sender past the hourly limit. MATERIALIZED
# matters: the reason is read twice, and PostgreSQL would otherwise check twice.
DECIDE_SQL = f"""
    WITH verdict AS MATERIALIZED (
        SELECT CASE WHEN %(status)s='approved' AND %(limit)s > 0 AND EXISTS ({HOURLY_LIMIT_SQL})
                    THEN 'hourly_limit' WHEN %(status)s='blocked' THEN 'fraud_score' END AS reason
    ), payment AS MATERIALIZED (
        SELECT status, type, metadata->>'flow' AS flow FROM ledger_entries
        WHERE payment_id=%(id)s FOR UPDATE
    ), decided AS (
        UPDATE ledger_entries e SET status=CASE WHEN reason IS NULL THEN 'approved' ELSE 'blocked' END,
          fraud_score=%(score)s,
          metadata=e.metadata || jsonb_strip_nulls(jsonb_build_object('blockReason', reason))
        FROM verdict, payment p
        WHERE e.payment_id=%(id)s AND p.type='payment' AND p.flow='v2'
          AND p.status='pending' RETURNING e.payment_id, e.status
    ), queued AS (
        INSERT INTO outbox_events(event_type,payload)
        SELECT 'charge', jsonb_strip_nulls(jsonb_build_object(
          'paymentId', payment_id::text, 'traceparent', %(parent)s::text))
        FROM decided WHERE status='approved'
    ) SELECT status FROM decided"""


async def decide(decisions: list[tuple]) -> list[Optional[str]]:
    """Commit decisions and their follow-up work together before acknowledging Redis.

    Takes (payment_id, status, fraud_score, traceparent) tuples. Returns the recorded
    status for each, or None if another delivery already decided that payment.

    One commit covers the whole batch. With synchronous replication the commit is
    most of the cost of a decision, so paying it per payment limits throughput.
    """
    for _, status, score, _ in decisions:
        if status not in ("approved", "blocked") or not 0 <= score <= 1:
            raise ValueError("Invalid fraud decision")
    async with _pool.connection() as conn, conn.transaction():
        # A pipeline sends every statement without waiting for the previous reply.
        # PostgreSQL still runs them in order, each with a fresh snapshot, so a
        # payment counts earlier approvals from this batch towards its limit.
        async with conn.pipeline():
            # Decide for one sender at a time, or parallel workers could each approve
            # part of a split transfer. Decisions only need to exclude each other, so
            # do not lock wallets: that would stop these senders paying meanwhile.
            # The fixed order prevents two batches from deadlocking.
            await conn.execute(
                """SELECT pg_advisory_xact_lock(key) FROM (
                     SELECT DISTINCT hashtextextended(sender_id::text, 0) AS key
                     FROM ledger_entries WHERE payment_id=ANY(%s::uuid[]) ORDER BY key
                   ) senders""", ([item[0] for item in decisions],))
            results = [await conn.execute(DECIDE_SQL, {
                "id": payment_id, "status": status, "score": round(score, 3),
                "limit": settings.hourly_send_limit, "parent": parent,
            }) for payment_id, status, score, parent in decisions]
        rows = [await result.fetchone() for result in results]
    return [row[0] if row else None for row in rows]


async def update_transaction_status(payment_id: str, status: str, fraud_score: float) -> Optional[str]:
    return (await decide([(payment_id, status, fraud_score, current_parent())]))[0]


def unavailable(error: Exception) -> bool:
    """Tell a lost database apart from a payment that PostgreSQL refused."""
    return isinstance(error, PoolTimeout) or (
        isinstance(error, psycopg.OperationalError) and (error.sqlstate or "08")[:2] in ("08", "57"))


async def healthy() -> bool:
    try:
        async with _pool.connection(timeout=2) as conn:
            await conn.execute("SELECT 1")
        return True
    except Exception:
        return False

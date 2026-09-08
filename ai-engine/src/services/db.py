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


async def update_transaction_status(
    payment_id: str,
    status: str,
    fraud_score: float,
) -> bool:
    """
    Update a transaction's status and fraud score in the ledger_entries table.

    Called by the worker after fraud scoring to set status to 'approved' or 'blocked'.

    Args:
        payment_id: The payment UUID to update.
        status: New status ('approved' or 'blocked').
        fraud_score: The fraud probability score (0.0 - 1.0).

    Returns:
        True if a row was updated, False otherwise.
    """
    if _pool is None:
        logger.error("Database pool not initialized — cannot update transaction %s", payment_id)
        return False

    try:
        async with _pool.connection() as conn:
            async with conn.cursor() as cur:
                await cur.execute(
                    """
                    UPDATE ledger_entries
                    SET status = %s, fraud_score = %s
                    WHERE payment_id = %s
                    """,
                    (status, round(fraud_score, 4), payment_id),
                )
                updated = cur.rowcount > 0

        if updated:
            logger.info(
                "Transaction %s updated — status: %s, fraud_score: %.4f",
                payment_id,
                status,
                fraud_score,
            )
        else:
            logger.warning(
                "Transaction %s not found in ledger — no rows updated",
                payment_id,
            )

        return updated

    except Exception as e:
        logger.error(
            "Failed to update transaction %s in Postgres: %s",
            payment_id,
            str(e),
            exc_info=True,
        )
        return False

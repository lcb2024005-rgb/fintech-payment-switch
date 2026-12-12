# =============================================================================
# Fraud Scoring Service
# =============================================================================
# Read-only rule or model inference. Only the authenticated pipeline may block IPs.
# =============================================================================

import logging
from typing import Optional

import redis.asyncio as aioredis

from ..config import settings
from ..model.fraud_model import fraud_model
from ..schemas.transaction import FraudScore, TransactionInput

logger = logging.getLogger(__name__)

# Async Redis client for blocking rules
_redis_client: Optional[aioredis.Redis] = None


async def get_redis() -> aioredis.Redis:
    """Get or create the async Redis client."""
    global _redis_client
    if _redis_client is None:
        _redis_client = aioredis.from_url(
            settings.redis_url,
            decode_responses=True,
            socket_connect_timeout=5,
        )
    return _redis_client


async def score_transaction(transaction: TransactionInput) -> FraudScore:
    """Read-only inference. HTTP callers cannot install IP blocking rules."""
    score = fraud_model.predict(
        amount=transaction.amount,
        ip=transaction.ip,
        timestamp=transaction.timestamp,
        user_id=transaction.user_id,
    )

    threshold = settings.fraud_threshold if fraud_model.is_loaded else settings.fallback_threshold
    is_fraudulent = score >= threshold
    action_taken = None

    result = FraudScore(
        payment_id=transaction.payment_id,
        score=round(score, 4),
        is_fraudulent=is_fraudulent,
        threshold=threshold,
        action_taken=action_taken,
        model_version=fraud_model.version if fraud_model.is_loaded else "rules-demo-v1",
    )

    logger.info(
        "Transaction scored — Payment: %s | Score: %.4f | Fraudulent: %s | Action: %s",
        transaction.payment_id,
        score,
        is_fraudulent,
        action_taken or "none",
    )

    return result


async def close_redis():
    """Close the async Redis connection."""
    global _redis_client
    if _redis_client:
        await _redis_client.aclose()
        _redis_client = None

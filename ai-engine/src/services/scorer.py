# =============================================================================
# Fraud Scoring Service
# =============================================================================
# Scores transactions using the hybrid ML model and writes IP blocking
# rules to Redis when fraud probability exceeds the threshold.
# =============================================================================

import logging
import redis.asyncio as aioredis
from typing import Optional
from ..config import settings
from ..model.fraud_model import fraud_model
from ..schemas.transaction import TransactionInput, FraudScore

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
    """
    Score a transaction for fraud probability and take automated action.

    If the score exceeds FRAUD_THRESHOLD (default 0.85):
    - Writes a blocking rule to Redis: SET block:ip:{ip} 1 EX 86400
    - The Node.js gateway checks this rule on every request
    """
    # Run ML model inference
    score = fraud_model.predict(
        amount=transaction.amount,
        ip=transaction.ip,
        timestamp=transaction.timestamp,
        user_id=transaction.user_id,
    )

    is_fraudulent = score >= settings.fraud_threshold
    action_taken = None

    # ── Automated Threat Mitigation ───────────────────────────────────────
    if is_fraudulent and transaction.ip and transaction.ip != "unknown":
        try:
            redis_client = await get_redis()

            # Write blocking rule directly to Redis
            block_key = f"block:ip:{transaction.ip}"
            await redis_client.set(block_key, "1", ex=settings.block_ttl)

            action_taken = "ip_blocked"

            logger.warning(
                "🚨 FRAUD DETECTED — IP blocked: %s | Score: %.4f | Payment: %s | Amount: $%.2f",
                transaction.ip,
                score,
                transaction.payment_id,
                transaction.amount,
            )
        except Exception as e:
            logger.error("Failed to write IP blocking rule: %s", str(e))
            action_taken = "block_failed"
    elif is_fraudulent:
        logger.warning(
            "⚠️ FRAUD DETECTED — No IP to block | Score: %.4f | Payment: %s",
            score,
            transaction.payment_id,
        )

    # Build result
    result = FraudScore(
        payment_id=transaction.payment_id,
        score=round(score, 4),
        is_fraudulent=is_fraudulent,
        threshold=settings.fraud_threshold,
        action_taken=action_taken,
        model_version=fraud_model.version,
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
        await _redis_client.close()
        _redis_client = None

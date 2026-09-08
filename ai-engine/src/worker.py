# =============================================================================
# Redis Streams Consumer Worker
# =============================================================================
# Continuously reads transaction metadata from the fraud:transactions stream
# using XREADGROUP consumer groups for reliable, at-least-once processing.
# =============================================================================

import asyncio
import logging
import socket
import redis.asyncio as aioredis
from typing import Optional
from .config import settings
from .schemas.transaction import TransactionInput
from .services.scorer import score_transaction
from .services.db import update_transaction_status, init_pool as init_db_pool, close_pool as close_db_pool

logger = logging.getLogger(__name__)


class FraudStreamWorker:
    """
    Redis Streams consumer that reads transaction metadata and
    scores each transaction for fraud using the ML model.
    """

    def __init__(self):
        self.stream_name = settings.fraud_stream_name
        self.group_name = settings.fraud_consumer_group
        self.consumer_name = settings.consumer_name or f"ai-worker-{socket.gethostname()}"
        self.redis: Optional[aioredis.Redis] = None
        self._running = False

    async def connect(self):
        """Initialize Redis connection and ensure consumer group exists."""
        self.redis = aioredis.from_url(
            settings.redis_url,
            decode_responses=True,
            socket_connect_timeout=5,
        )

        # Create consumer group (idempotent — ignore if already exists)
        try:
            await self.redis.xgroup_create(
                self.stream_name,
                self.group_name,
                id="0",
                mkstream=True,
            )
            logger.info(
                "Created consumer group '%s' on stream '%s'",
                self.group_name,
                self.stream_name,
            )
        except aioredis.ResponseError as e:
            if "BUSYGROUP" in str(e):
                logger.debug("Consumer group '%s' already exists", self.group_name)
            else:
                raise

    async def start(self):
        """Start the consumer loop."""
        await self.connect()

        # Initialize Postgres connection pool for write-back
        try:
            await init_db_pool()
            logger.info("✅ Postgres connection pool ready for worker write-back")
        except Exception as e:
            logger.error("Failed to initialize Postgres pool: %s — write-back disabled", str(e))

        self._running = True

        logger.info(
            "🤖 Fraud stream worker started — Consumer: %s | Group: %s | Stream: %s",
            self.consumer_name,
            self.group_name,
            self.stream_name,
        )

        while self._running:
            try:
                # Read new messages from the stream (block for 5 seconds if no messages)
                messages = await self.redis.xreadgroup(
                    groupname=self.group_name,
                    consumername=self.consumer_name,
                    streams={self.stream_name: ">"},
                    count=10,
                    block=5000,
                )

                if not messages:
                    continue

                for stream_name, stream_messages in messages:
                    for message_id, fields in stream_messages:
                        await self._process_message(message_id, fields)

            except aioredis.ConnectionError as e:
                logger.error("Redis connection lost: %s — retrying in 5s", str(e))
                await asyncio.sleep(5)
                await self.connect()

            except Exception as e:
                logger.error("Worker error: %s", str(e), exc_info=True)
                await asyncio.sleep(1)

    async def _process_message(self, message_id: str, fields: dict):
        """Process a single transaction message from the stream."""
        try:
            logger.debug("Processing message %s: %s", message_id, fields)

            # Parse transaction metadata from stream fields
            transaction = TransactionInput(
                payment_id=fields.get("payment_id", "unknown"),
                user_id=fields.get("user_id", "unknown"),
                amount=float(fields.get("amount", 0)),
                currency=fields.get("currency", "USD"),
                ip=fields.get("ip", "unknown"),
                recipient_id=fields.get("recipient_id") or None,
                timestamp=float(fields.get("timestamp", 0)) or None,
            )

            # Score the transaction
            result = await score_transaction(transaction)

            logger.info(
                "Scored message %s — Payment: %s | Score: %.4f | Fraudulent: %s",
                message_id,
                result.payment_id,
                result.score,
                result.is_fraudulent,
            )

            # ── Update transaction status in Postgres ─────────────────────
            status = "blocked" if result.is_fraudulent else "approved"
            await update_transaction_status(
                payment_id=result.payment_id,
                status=status,
                fraud_score=result.score,
            )

            # ── Publish approved transactions to ledger settlement stream ─
            if status == "approved":
                try:
                    await self.redis.xadd(
                        settings.ledger_stream_name,
                        {
                            "payment_id": result.payment_id,
                            "sender_id": transaction.user_id,
                            "recipient_id": transaction.recipient_id or "",
                            "amount": str(transaction.amount),
                            "currency": transaction.currency,
                            "fraud_score": str(result.score),
                        },
                    )
                    logger.info(
                        "Published settlement message for payment %s to %s",
                        result.payment_id,
                        settings.ledger_stream_name,
                    )
                except Exception as e:
                    logger.error(
                        "Failed to publish settlement for payment %s: %s",
                        result.payment_id,
                        str(e),
                    )

            # Acknowledge the message (removes from Pending Entries List)
            await self.redis.xack(self.stream_name, self.group_name, message_id)

            # Clear any retry counter on success
            await self.redis.delete(f"retry:{message_id}")

        except Exception as e:
            # ── Dead-Letter Queue: retry tracking ─────────────────────────
            retry_key = f"retry:{message_id}"
            retry_count = await self.redis.incr(retry_key)
            await self.redis.expire(retry_key, 3600)  # 1 hour TTL

            if retry_count > settings.max_retries:
                # Poison message — push to DLQ with payload + error trace
                import traceback

                dlq_payload = {
                    "original_message_id": message_id,
                    "error": str(e),
                    "traceback": traceback.format_exc(),
                    "retry_count": str(retry_count),
                    **{k: str(v) for k, v in fields.items()},
                }

                try:
                    await self.redis.xadd(settings.dlq_stream_name, dlq_payload)
                    logger.error(
                        "Message %s moved to DLQ after %d failures: %s",
                        message_id,
                        retry_count,
                        str(e),
                    )
                except Exception as dlq_err:
                    logger.error(
                        "Failed to push message %s to DLQ: %s",
                        message_id,
                        str(dlq_err),
                    )

                # ACK the poison message from the primary stream
                await self.redis.xack(self.stream_name, self.group_name, message_id)
                await self.redis.delete(retry_key)
            else:
                logger.warning(
                    "Message %s processing failed (attempt %d/%d): %s",
                    message_id,
                    retry_count,
                    settings.max_retries,
                    str(e),
                )
                # Don't ACK — message remains in PEL for retry

    async def stop(self):
        """Stop the consumer loop and close connections."""
        self._running = False
        if self.redis:
            await self.redis.close()
        await close_db_pool()
        logger.info("Fraud stream worker stopped")


# Singleton worker instance
worker = FraudStreamWorker()

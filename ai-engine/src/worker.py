# =============================================================================
# Redis Streams Consumer Worker
# =============================================================================
# Continuously reads transaction metadata from the fraud:transactions stream
# using XREADGROUP consumer groups for reliable, at-least-once processing.
# =============================================================================

import asyncio
import logging
import os
import socket
from typing import Optional
from uuid import UUID

import redis.asyncio as aioredis

from .config import settings
from .services.db import close_pool as close_db_pool
from .services.db import init_pool as init_db_pool
from .services.db import pending_payment, update_transaction_status
from .services.scorer import score_transaction

logger = logging.getLogger(__name__)


class FraudStreamWorker:
    """
    Redis Streams consumer that reads transaction metadata and
    scores each transaction for fraud using the ML model.
    """

    def __init__(self):
        self.stream_name = settings.fraud_stream_name
        self.group_name = settings.fraud_consumer_group
        self.consumer_name = settings.consumer_name or f"ai-worker-{socket.gethostname()}-{os.getpid()}"
        self.redis: Optional[aioredis.Redis] = None
        self._running = False

    async def connect(self):
        """Initialize Redis connection and ensure consumer group exists."""
        if self.redis is not None:
            await self.redis.aclose()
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
        while True:
            try:
                await self.connect()
                break
            except (aioredis.ConnectionError, aioredis.TimeoutError):
                logger.warning("Waiting for Redis before starting the worker")
                await asyncio.sleep(2)

        # Initialize Postgres connection pool for write-back
        await init_db_pool()
        cursor = "0-0"
        self._running = True

        logger.info(
            "🤖 Fraud stream worker started — Consumer: %s | Group: %s | Stream: %s",
            self.consumer_name,
            self.group_name,
            self.stream_name,
        )

        while self._running:
            try:
                claimed = await self.redis.xautoclaim(
                    self.stream_name, self.group_name, self.consumer_name, 60000, cursor, count=10)
                cursor = claimed[0]
                for message_id, fields in claimed[1]:
                    await self._process_message(message_id, fields)
                messages = await self.redis.xreadgroup(
                    groupname=self.group_name,
                    consumername=self.consumer_name,
                    streams={self.stream_name: ">"},
                    count=10,
                    block=5000,
                )

                await self.redis.set(f"{self.stream_name}:heartbeat", "1", ex=45)
                if not messages:
                    continue

                for _, stream_messages in messages:
                    for message_id, fields in stream_messages:
                        await self._process_message(message_id, fields)

            except aioredis.ResponseError as e:
                if "NOGROUP" in str(e):
                    try:
                        await self.connect()
                    except (aioredis.ConnectionError, aioredis.TimeoutError) as err:
                        logger.error("Could not recreate the consumer group: %s", err)
                        await asyncio.sleep(1)
                else:
                    logger.error("Redis error: %s", e)
                    await asyncio.sleep(1)
            except aioredis.ConnectionError as e:
                logger.error("Redis connection lost: %s — retrying in 5s", str(e))
                await asyncio.sleep(5)
                # redis-py reconnects on the next command. NOGROUP is handled above.

            except Exception as e:
                logger.error("Worker error: %s", str(e), exc_info=True)
                await asyncio.sleep(1)

    async def _process_message(self, message_id: str, fields: dict):
        """Process a single transaction message from the stream."""
        try:
            payment_id = str(UUID(fields["payment_id"]))
            transaction = await pending_payment(payment_id)
            if transaction is not None:
                result = await score_transaction(transaction)
                status = "blocked" if result.is_fraudulent else "approved"
                decision = await update_transaction_status(payment_id, status, result.score)
                # Reaching a spending limit is not evidence against the address.
                if settings.auto_block_ip and decision == "blocked" and result.is_fraudulent and transaction.ip != "unknown":
                    await self.redis.set(f"block:ip:{transaction.ip}", "1", ex=settings.block_ttl)
            await self.redis.xack(self.stream_name, self.group_name, message_id)
            await self.redis.xdel(self.stream_name, message_id)

            # Clear any retry counter on success
            await self.redis.delete(f"retry:{self.stream_name}:{message_id}")

        except Exception as e:
            # ── Dead-Letter Queue: retry tracking ─────────────────────────
            retry_key = f"retry:{self.stream_name}:{message_id}"
            retry_count = await self.redis.incr(retry_key)
            await self.redis.expire(retry_key, 3600)  # 1 hour TTL

            if retry_count > settings.max_retries:
                # Poison message — push to DLQ with payload + error trace

                dlq_payload = {
                    "original_message_id": message_id,
                    "error": str(e),

                    "retry_count": str(retry_count),
                    "payment_id": str(fields.get("payment_id", "")),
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
                    return

                # ACK the poison message from the primary stream
                await self.redis.xack(self.stream_name, self.group_name, message_id)
                await self.redis.xdel(self.stream_name, message_id)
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
            await self.redis.aclose()
        await close_db_pool()
        logger.info("Fraud stream worker stopped")


# Singleton worker instance
worker = FraudStreamWorker()

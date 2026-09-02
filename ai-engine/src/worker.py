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
from ..config import settings
from ..schemas.transaction import TransactionInput
from ..services.scorer import score_transaction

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

            # Acknowledge the message (removes from Pending Entries List)
            await self.redis.xack(self.stream_name, self.group_name, message_id)

        except Exception as e:
            logger.error(
                "Failed to process message %s: %s",
                message_id,
                str(e),
                exc_info=True,
            )
            # Don't ACK — message remains in PEL for retry

    async def stop(self):
        """Stop the consumer loop and close connections."""
        self._running = False
        if self.redis:
            await self.redis.close()
        logger.info("Fraud stream worker stopped")


# Singleton worker instance
worker = FraudStreamWorker()

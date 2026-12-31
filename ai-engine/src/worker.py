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
from time import perf_counter, time_ns
from typing import Optional
from uuid import UUID

import redis.asyncio as aioredis

from .config import settings
from .delivery_metrics import observe_decision
from .services.db import close_pool as close_db_pool
from .services.db import init_pool as init_db_pool
from .services.db import pending_payment, update_transaction_status
from .services.scorer import score_transaction
from .tracing import decision_span, mark_failure

logger = logging.getLogger(__name__)

# One Redis operation fences consumers that lost their delivery to XAUTOCLAIM.
# Return -1 for a stale delivery, 0 for success, or the number of failed attempts.
FINALIZE_DELIVERY = """
local source, dlq, retry = KEYS[1], KEYS[2], KEYS[3]
local group, consumer, id = ARGV[1], ARGV[2], ARGV[3]
local failure, payment, limit = ARGV[4], ARGV[5], tonumber(ARGV[6])
local pending = redis.call('XPENDING', source, group, id, id, 1)
if not pending[1] or pending[1][2] ~= consumer then return -1 end

local count = 0
if failure ~= '' then
    count = tonumber(redis.call('GET', retry) or '0') + 1
    if count <= limit then
        redis.call('SET', retry, count, 'EX', 3600)
        return count
    end
    -- Redis scripts do not roll back errors. Write the DLQ before removing anything.
    redis.call('XADD', dlq, '*', 'original_message_id', id, 'payment_id', payment,
               'error', failure, 'retry_count', tostring(count))
end

redis.call('XACK', source, group, id)
redis.call('XDEL', source, id)
redis.call('DEL', retry)
return count
"""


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
                await self._process_batch(claimed[1])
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
                    await self._process_batch(stream_messages)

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

    async def _process_batch(self, messages):
        """Overlap independent database waits. Sender limits still serialize on the wallet row."""
        width = settings.fraud_concurrency
        for start in range(0, len(messages), width):
            batch = messages[start:start + width]
            if len(batch) == 1:
                await self._process_message(*batch[0])
                continue
            # Finish all in-flight acknowledgements before the outer loop replaces Redis.
            results = await asyncio.gather(
                *(self._process_message(*delivery) for delivery in batch), return_exceptions=True)
            for result in results:
                if isinstance(result, BaseException):
                    raise result

    async def _process_message(self, message_id: str, fields: dict):
        """Score using the database snapshot. Broker failures are separate from scoring."""
        with decision_span(fields.get("traceparent")):
            await self._handle_delivery(message_id, fields)

    async def _handle_delivery(self, message_id: str, fields: dict):
        payment_id = ""
        block_ip = None
        stage = "invalid_payment_id"
        try:
            payment_id = str(UUID(fields["payment_id"]))
            stage = "payment_lookup_failed"
            started_ms = time_ns() // 1_000_000
            started = perf_counter()
            transaction = await pending_payment(payment_id)
            if transaction is not None:
                loaded = perf_counter()
                stage = "scoring_failed"
                result = await score_transaction(transaction)
                status = "blocked" if result.is_fraudulent else "approved"
                scored = perf_counter()
                stage = "decision_failed"
                decision = await update_transaction_status(payment_id, status, result.score)
                if decision in ("approved", "blocked"):
                    # A competing delivery returns None. Only time the committed transition.
                    try:
                        observe_decision(message_id, transaction.timestamp, started_ms,
                                         loaded - started, scored - loaded, perf_counter() - scored)
                    except Exception:
                        logger.warning("Could not record fraud decision timing")
                # Reaching a spending limit is not evidence against the address.
                if settings.auto_block_ip and decision == "blocked" and result.is_fraudulent and transaction.ip != "unknown":
                    block_ip = transaction.ip
        except Exception:
            # Exception text can contain payment data or database connection details.
            mark_failure()
            failure = stage
        else:
            failure = ""

        if block_ip:
            try:
                await self.redis.set(f"block:ip:{block_ip}", "1", ex=settings.block_ttl)
            except aioredis.RedisError:
                logger.warning("Optional IP block failed for message %s", message_id)

        # Losing the reply here must never count as a new fraud processing failure.
        count = await self.redis.eval(
            FINALIZE_DELIVERY, 3,
            self.stream_name, settings.dlq_stream_name, f"retry:{self.stream_name}:{message_id}",
            self.group_name, self.consumer_name, message_id, failure, payment_id, settings.max_retries,
        )
        if count == -1:
            logger.debug("Message %s no longer belongs to this consumer", message_id)
        elif count > settings.max_retries:
            logger.error("Message %s moved to DLQ after %d failures: %s", message_id, count, failure)
        elif count:
            logger.warning("Message %s failed (attempt %d/%d): %s", message_id, count, settings.max_retries, failure)

    async def stop(self):
        """Stop the consumer loop and close connections."""
        self._running = False
        if self.redis:
            await self.redis.aclose()
        await close_db_pool()
        logger.info("Fraud stream worker stopped")


# Singleton worker instance
worker = FraudStreamWorker()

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
from contextlib import ExitStack
from time import perf_counter, time_ns
from typing import Optional
from uuid import UUID

import redis.asyncio as aioredis

from .config import settings
from .delivery_metrics import observe_decision
from .services.db import close_pool as close_db_pool
from .services.db import decide, pending_payment, pending_payments, unavailable, update_transaction_status
from .services.db import init_pool as init_db_pool
from .services.scorer import score_transaction
from .tracing import current_parent, decision_span, mark_failure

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
                    self.stream_name, self.group_name, self.consumer_name, 60000, cursor,
                    count=settings.fraud_batch_size)
                cursor = claimed[0]
                await self._process_deliveries(claimed[1])
                messages = await self.redis.xreadgroup(
                    groupname=self.group_name,
                    consumername=self.consumer_name,
                    streams={self.stream_name: ">"},
                    count=settings.fraud_batch_size,
                    block=5000,
                )

                await self.redis.set(f"{self.stream_name}:heartbeat", "1", ex=45)
                if not messages:
                    continue

                for _, stream_messages in messages:
                    await self._process_deliveries(stream_messages)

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

    async def _process_deliveries(self, messages):
        """Decide payments together. Anything unusual gets its own transaction and retry count."""
        size = settings.fraud_batch_size
        for start in range(0, len(messages), size):
            batch = messages[start:start + size]
            if len(batch) > 1:
                batch = await self._decide_together(batch)
            await self._process_batch(batch)

    async def _decide_together(self, messages):
        """Commit one batch. Return the deliveries that still need individual handling."""
        alone, deliveries = [], []
        for message_id, fields in messages:
            try:
                deliveries.append((message_id, fields, str(UUID(fields["payment_id"]))))
            except Exception:
                alone.append((message_id, fields))
        if not deliveries:
            return alone
        finished = []
        try:
            with ExitStack() as spans:
                parents = {}
                for message_id, fields, _ in deliveries:
                    spans.enter_context(decision_span(fields.get("traceparent")))
                    parents[message_id] = current_parent()
                started_ms, started = time_ns() // 1_000_000, perf_counter()
                payments = await pending_payments([item[2] for item in deliveries])
                lookup = perf_counter() - started
                scored = []
                for message_id, fields, payment_id in deliveries:
                    payment = payments.get(payment_id)
                    if payment is None:
                        # Already decided. There is nothing left except the acknowledgement.
                        finished.append(message_id)
                        continue
                    before = perf_counter()
                    try:
                        result = await score_transaction(payment)
                    except Exception:
                        alone.append((message_id, fields))
                        continue
                    scored.append((message_id, payment_id, payment, result, perf_counter() - before))
                decisions = []
                if scored:
                    before = perf_counter()
                    decisions = await decide([
                        (payment_id, "blocked" if result.is_fraudulent else "approved", result.score, parents[message_id])
                        for message_id, payment_id, _, result, _ in scored])
                    commit = perf_counter() - before
        except Exception as error:
            if unavailable(error):
                # Nothing was acknowledged. Every delivery stays pending and is reclaimed.
                raise ConnectionError("Database unavailable during a fraud batch") from None
            # One refused payment rolls back the batch. Isolate it without delaying the rest.
            logger.warning("Fraud batch of %d rolled back, deciding individually", len(messages))
            return messages

        for (message_id, _, payment, result, scoring), decision in zip(scored, decisions, strict=True):
            finished.append(message_id)
            if decision:
                self._observe(message_id, payment, started_ms, lookup, scoring, commit)
            await self._block_ip(message_id, payment, result, decision)
        await self._acknowledge(finished)
        return alone

    async def _acknowledge(self, message_ids):
        pipeline = self.redis.pipeline(transaction=False)
        for message_id in message_ids:
            pipeline.eval(FINALIZE_DELIVERY, 3, *self._delivery_keys(message_id),
                          self.group_name, self.consumer_name, message_id, "", "", settings.max_retries)
        # Redis-py would put the script and its arguments in the error text.
        for result in await pipeline.execute(raise_on_error=False):
            if isinstance(result, Exception):
                raise result

    def _delivery_keys(self, message_id):
        return self.stream_name, settings.dlq_stream_name, f"retry:{self.stream_name}:{message_id}"

    def _observe(self, message_id, payment, started_ms, lookup, scoring, commit):
        try:
            observe_decision(message_id, payment.timestamp, started_ms, lookup, scoring, commit)
        except Exception:
            logger.warning("Could not record fraud decision timing")

    async def _block_ip(self, message_id, payment, result, decision):
        # Reaching a spending limit is not evidence against the address.
        if not (settings.auto_block_ip and decision == "blocked" and result.is_fraudulent and payment.ip != "unknown"):
            return
        try:
            await self.redis.set(f"block:ip:{payment.ip}", "1", ex=settings.block_ttl)
        except aioredis.RedisError:
            logger.warning("Optional IP block failed for message %s", message_id)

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
        decided = None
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
                    self._observe(message_id, transaction, started_ms,
                                  loaded - started, scored - loaded, perf_counter() - scored)
                decided = (transaction, result, decision)
        except Exception:
            # Exception text can contain payment data or database connection details.
            mark_failure()
            failure = stage
        else:
            failure = ""

        if decided:
            await self._block_ip(message_id, *decided)

        # Losing the reply here must never count as a new fraud processing failure.
        count = await self.redis.eval(
            FINALIZE_DELIVERY, 3,
            *self._delivery_keys(message_id),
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

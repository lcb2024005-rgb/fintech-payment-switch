"""Exercise real stream state in CI. Only the private test keys are touched."""

import asyncio
import os
from contextlib import asynccontextmanager
from unittest.mock import patch
from uuid import uuid4

import pytest
import redis.asyncio as aioredis

from src.config import settings
from src.worker import FraudStreamWorker

pytestmark = pytest.mark.skipif(not os.getenv("TEST_REDIS_URL"), reason="requires disposable Redis 7")


@asynccontextmanager
async def delivery(fields):
    stream = f"test:{uuid4()}:fraud"
    dlq = f"{stream}:dlq"
    worker = FraudStreamWorker()
    worker.stream_name = stream
    worker.consumer_name = "first"
    group = worker.group_name
    async with aioredis.from_url(os.environ["TEST_REDIS_URL"], decode_responses=True) as redis:
        worker.redis = redis
        await redis.xgroup_create(stream, group, id="0", mkstream=True)
        message_id = await redis.xadd(stream, fields)
        retry = f"retry:{stream}:{message_id}"
        try:
            result = await redis.xreadgroup(group, worker.consumer_name, {stream: ">"}, count=1)
            assert result[0][1][0] == (message_id, fields)
            with patch.object(settings, "dlq_stream_name", dlq), patch.object(settings, "max_retries", 1):
                yield worker, message_id, retry, dlq
        finally:
            await redis.delete(stream, retry, dlq)


def test_only_current_owner_can_finish_a_reclaimed_delivery(caplog):
    async def run():
        fields = {"payment_id": "private-invalid-id", "note": "private-payload"}
        async with delivery(fields) as (worker, mid, retry, dlq):
            redis, stream, group = worker.redis, worker.stream_name, worker.group_name
            await worker._process_message(mid, fields)
            assert await redis.get(retry) == "1"
            assert 0 < await redis.ttl(retry) <= 3600

            await redis.xclaim(stream, group, "replacement", 0, [mid])
            await worker._process_message(mid, fields)
            assert await redis.xlen(dlq) == 0
            assert await redis.get(retry) == "1"
            assert (await redis.xpending_range(stream, group, mid, mid, 1))[0]["consumer"] == "replacement"

            worker.consumer_name = "replacement"
            await redis.set(dlq, "wrong-type")
            with pytest.raises(aioredis.ResponseError):
                await worker._process_message(mid, fields)
            assert await redis.xlen(stream) == 1
            assert (await redis.xpending(stream, group))["pending"] == 1
            assert await redis.get(retry) == "1"

            await redis.delete(dlq)
            await worker._process_message(mid, fields)
            # A lost reply followed by another attempt must not duplicate the handoff.
            await worker._process_message(mid, fields)
            assert await redis.xlen(stream) == 0
            assert (await redis.xpending(stream, group))["pending"] == 0
            assert await redis.get(retry) is None
            assert [entry for _, entry in await redis.xrange(dlq)] == [{
                "original_message_id": mid, "payment_id": "", "error": "invalid_payment_id", "retry_count": "2"
            }]

    asyncio.run(run())
    assert "private-" not in caplog.text


def test_transient_database_failure_is_cleared_on_replay(caplog):
    async def run():
        fields = {"payment_id": str(uuid4())}
        async with delivery(fields) as (worker, mid, retry, dlq):
            redis, stream, group = worker.redis, worker.stream_name, worker.group_name
            with patch("src.worker.pending_payment", side_effect=RuntimeError("private-query-details")):
                await worker._process_message(mid, fields)
            assert (await redis.xpending(stream, group))["pending"] == 1
            assert await redis.get(retry) == "1"
            await redis.xclaim(stream, group, "replacement", 0, [mid])
            with patch("src.worker.pending_payment", return_value=None):
                # The first consumer sees a committed decision after losing ownership.
                await worker._process_message(mid, fields)
                assert await redis.get(retry) == "1"
                assert await redis.xlen(stream) == 1
                assert (await redis.xpending(stream, group))["pending"] == 1
                worker.consumer_name = "replacement"
                await worker._process_message(mid, fields)
            assert await redis.exists(retry, dlq) == 0
            assert await redis.xlen(stream) == 0
            assert (await redis.xpending(stream, group))["pending"] == 0

    asyncio.run(run())
    assert "payment_lookup_failed" in caplog.text
    assert "private-query-details" not in caplog.text


def test_exhaustion_retains_only_canonical_id_and_failure_stage(caplog):
    async def run():
        payment = uuid4()
        fields = {"payment_id": payment.hex.upper(), "extra": "private-input"}
        async with delivery(fields) as (worker, mid, retry, dlq):
            with patch.object(settings, "max_retries", 0), \
                 patch("src.worker.pending_payment", return_value=object()), \
                 patch("src.worker.score_transaction", side_effect=RuntimeError("private-model-details")):
                await worker._process_message(mid, fields)
            assert await worker.redis.exists(retry) == 0
            assert [entry for _, entry in await worker.redis.xrange(dlq)] == [{
                "original_message_id": mid, "payment_id": str(payment), "error": "scoring_failed", "retry_count": "1"
            }]

    asyncio.run(run())
    assert "private-" not in caplog.text

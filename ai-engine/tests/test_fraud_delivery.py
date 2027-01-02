"""Exercise real stream state in CI. Only the private test keys are touched."""

import asyncio
import os
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import psycopg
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


@asynccontextmanager
async def batch(count):
    """Several real deliveries. The database is replaced by a dictionary of decisions."""
    payments = [str(uuid4()) for _ in range(count)]
    async with delivery({"payment_id": payments[0]}) as (worker, first, _, dlq):
        messages = [(first, {"payment_id": payments[0]})]
        for payment in payments[1:]:
            messages.append((await worker.redis.xadd(worker.stream_name, {"payment_id": payment}), {"payment_id": payment}))
        await worker.redis.xreadgroup(worker.group_name, worker.consumer_name, {worker.stream_name: ">"}, count=count)
        yield worker, payments, messages, dlq


def snapshot(payment_id):
    return SimpleNamespace(payment_id=payment_id, ip="unknown", timestamp=1000.0)


async def lookup(ids):
    return {payment_id: snapshot(payment_id) for payment_id in ids}


def test_batch_shares_one_commit_and_acknowledges_every_delivery():
    async def run():
        async with batch(5) as (worker, payments, messages, dlq):
            async def decide(items):
                calls.append([item[0] for item in items])
                return ["approved"] * len(items)

            calls = []
            with patch("src.worker.pending_payments", lookup), patch("src.worker.decide", decide), \
                 patch("src.worker.score_transaction", return_value=SimpleNamespace(is_fraudulent=False, score=0.1)):
                await worker._process_deliveries(messages)
            assert calls == [payments]
            assert await worker.redis.xlen(worker.stream_name) == 0
            assert (await worker.redis.xpending(worker.stream_name, worker.group_name))["pending"] == 0
            assert await worker.redis.exists(dlq) == 0

    asyncio.run(run())


def test_one_bad_payment_is_retried_alone_while_the_rest_finish():
    async def run():
        async with batch(4) as (worker, payments, messages, dlq):
            bad, settled = payments[2], []

            async def refuse(items):
                raise psycopg.errors.CheckViolation("private-constraint")

            async def one(payment_id, status, score):
                if payment_id == bad:
                    raise psycopg.errors.CheckViolation("private-constraint")
                settled.append(payment_id)
                return status

            async def find(payment_id):
                return snapshot(payment_id)

            with patch("src.worker.pending_payments", lookup), patch("src.worker.decide", refuse), \
                 patch("src.worker.pending_payment", find), patch("src.worker.update_transaction_status", one), \
                 patch("src.worker.score_transaction", return_value=SimpleNamespace(is_fraudulent=False, score=0.1)):
                await worker._process_deliveries(messages)
            assert settled == [p for p in payments if p != bad]
            left = await worker.redis.xpending_range(worker.stream_name, worker.group_name, "-", "+", 10)
            assert [item["message_id"] for item in left] == [messages[2][0]]
            assert await worker.redis.get(f"retry:{worker.stream_name}:{messages[2][0]}") == "1"
            await worker.redis.delete(f"retry:{worker.stream_name}:{messages[2][0]}")

    asyncio.run(run())


def test_lost_database_keeps_the_batch_pending_without_using_up_retries():
    async def run():
        async with batch(3) as (worker, _, messages, dlq):
            with patch("src.worker.pending_payments", side_effect=psycopg.OperationalError("private-host")), \
                 pytest.raises(ConnectionError) as lost:
                await worker._process_deliveries(messages)
            assert "private-host" not in str(lost.value)
            assert lost.value.__suppress_context__
            assert (await worker.redis.xpending(worker.stream_name, worker.group_name))["pending"] == 3
            for message_id, _ in messages:
                assert await worker.redis.get(f"retry:{worker.stream_name}:{message_id}") is None
            assert await worker.redis.exists(dlq) == 0

    asyncio.run(run())


def test_batch_cannot_acknowledge_a_reclaimed_delivery():
    async def run():
        async with batch(3) as (worker, _, messages, _dlq):
            async def decide(items):
                await worker.redis.xclaim(worker.stream_name, worker.group_name, "replacement", 0, [messages[1][0]])
                return ["approved"] * len(items)

            with patch("src.worker.pending_payments", lookup), patch("src.worker.decide", decide), \
                 patch("src.worker.score_transaction", return_value=SimpleNamespace(is_fraudulent=False, score=0.1)):
                await worker._process_deliveries(messages)
            left = await worker.redis.xpending_range(worker.stream_name, worker.group_name, "-", "+", 10)
            assert [(item["message_id"], item["consumer"]) for item in left] == [(messages[1][0], "replacement")]

    asyncio.run(run())

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
import redis.asyncio as aioredis
from pydantic import ValidationError

from src.config import Settings, settings
from src.schemas.transaction import TransactionInput
from src.services.scorer import score_transaction
from src.worker import FraudStreamWorker


@pytest.mark.parametrize("width", [1, 3])
def test_fraud_batch_bounds_inflight_work_and_includes_the_tail(width):
    worker = FraudStreamWorker()
    active = peak = 0
    seen = []

    async def process(message_id, fields):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0)
        seen.append((message_id, fields))
        active -= 1

    messages = [(str(i), {"payment_id": str(uuid4())}) for i in range(10)]
    with patch.object(settings, "fraud_concurrency", width), patch.object(worker, "_process_message", process):
        asyncio.run(worker._process_batch(messages))
    assert (peak, active) == (width, 0)
    assert sorted(seen) == messages


def test_broker_failure_waits_for_siblings_before_reconnecting():
    worker = FraudStreamWorker()
    completed = []

    async def process(message_id, fields):
        if message_id == "a":
            raise aioredis.ResponseError("NOGROUP")
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        completed.append(message_id)

    with patch.object(settings, "fraud_concurrency", 2), patch.object(worker, "_process_message", process):
        with pytest.raises(aioredis.ResponseError, match="NOGROUP"):
            asyncio.run(worker._process_batch([("a", {}), ("b", {}), ("c", {})]))
    assert completed == ["b"]


@pytest.mark.parametrize("width", [0, 7])
def test_fraud_concurrency_keeps_capacity_for_health_checks(width):
    with pytest.raises(ValidationError):
        Settings(fraud_concurrency=width)


def test_heuristic_high_risk_is_reachable_and_public_score_has_no_side_effects():
    tx = TransactionInput(payment_id=str(uuid4()), user_id="user", amount=10000, ip="203.0.113.8")
    with patch("src.services.scorer.get_redis", new_callable=AsyncMock) as redis:
        result = asyncio.run(score_transaction(tx))
        assert result.is_fraudulent
        redis.assert_not_called()


def test_database_failure_is_reported_without_exception_text():
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    worker.redis.eval.return_value = 1
    payment_id = str(uuid4())
    with patch("src.worker.pending_payment", side_effect=RuntimeError("database unavailable")):
        asyncio.run(worker._process_message("1-0", {"payment_id": payment_id}))
    worker.redis.eval.assert_awaited_once()
    assert worker.redis.eval.await_args.args[-3:-1] == ("payment_lookup_failed", payment_id)


def test_lost_ack_reply_after_commit_is_not_a_scoring_failure():
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    worker.redis.eval.side_effect = aioredis.ConnectionError("lost reply")
    payment_id = str(uuid4())
    with patch("src.worker.pending_payment", return_value=SimpleNamespace(ip="unknown")), \
         patch("src.worker.score_transaction", return_value=SimpleNamespace(is_fraudulent=False, score=0.1)), \
         patch("src.worker.update_transaction_status", return_value="approved") as update, \
         pytest.raises(aioredis.ConnectionError):
        asyncio.run(worker._process_message("2-0", {"payment_id": payment_id}))
    update.assert_awaited_once_with(payment_id, "approved", 0.1)
    worker.redis.eval.assert_awaited_once()
    assert worker.redis.eval.await_args.args[-3] == ""
    worker.redis.incr.assert_not_awaited()


def test_duplicate_approval_does_not_enqueue_from_redis():
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    worker.redis.eval.return_value = 0
    payment_id = str(uuid4())
    with patch("src.worker.pending_payment", return_value=SimpleNamespace(ip="127.0.0.1")), \
         patch("src.worker.score_transaction", return_value=SimpleNamespace(is_fraudulent=False, score=0.1)), \
         patch("src.worker.update_transaction_status", return_value=False) as update:
        asyncio.run(worker._process_message("3-0", {"payment_id": payment_id, "amount": "0.01"}))
    update.assert_awaited_once_with(payment_id, "approved", 0.1)
    worker.redis.xadd.assert_not_awaited()
    worker.redis.eval.assert_awaited_once()
    assert worker.redis.eval.await_args.args[-3] == ""


@pytest.mark.parametrize("error", [aioredis.ConnectionError, aioredis.TimeoutError])
def test_startup_waits_for_an_unreachable_redis(error):
    worker = FraudStreamWorker()
    with patch.object(worker, "connect", AsyncMock(side_effect=[error("down"), asyncio.CancelledError])) as connect, \
         patch("src.worker.asyncio.sleep", AsyncMock()), \
         pytest.raises(asyncio.CancelledError):
        asyncio.run(worker.start())
    assert connect.await_count == 2


def test_consumer_survives_losing_redis_while_recreating_its_group():
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    worker.redis.xautoclaim.side_effect = [aioredis.ResponseError("NOGROUP missing"), asyncio.CancelledError]
    with patch.object(worker, "connect", AsyncMock(side_effect=[None, aioredis.ConnectionError("down")])), \
         patch("src.worker.init_db_pool", AsyncMock()), \
         patch("src.worker.asyncio.sleep", AsyncMock()), \
         pytest.raises(asyncio.CancelledError):
        asyncio.run(worker.start())
    assert worker.redis.xautoclaim.await_count == 2


@pytest.mark.parametrize("fraudulent, banned", [(True, True), (False, False)])
def test_only_a_fraud_score_can_ban_an_address(fraudulent, banned):
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    worker.redis.eval.return_value = 0
    with patch("src.worker.pending_payment", return_value=SimpleNamespace(ip="203.0.113.8")), \
         patch("src.worker.score_transaction", return_value=SimpleNamespace(is_fraudulent=fraudulent, score=0.1)), \
         patch("src.worker.update_transaction_status", return_value="blocked"), \
         patch("src.worker.settings.auto_block_ip", True):
        asyncio.run(worker._process_message("4-0", {"payment_id": str(uuid4())}))
    assert worker.redis.set.await_count == int(banned)


def test_optional_ip_block_failure_keeps_the_committed_decision(caplog):
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    worker.redis.eval.return_value = 0
    worker.redis.set.side_effect = aioredis.TimeoutError("private-address")
    with patch("src.worker.pending_payment", return_value=SimpleNamespace(ip="203.0.113.8")), \
         patch("src.worker.score_transaction", return_value=SimpleNamespace(is_fraudulent=True, score=0.95)), \
         patch("src.worker.update_transaction_status", return_value="blocked"), \
         patch("src.worker.settings.auto_block_ip", True):
        asyncio.run(worker._process_message("5-0", {"payment_id": str(uuid4())}))
    worker.redis.set.assert_awaited_once()
    worker.redis.eval.assert_awaited_once()
    assert worker.redis.eval.await_args.args[-3] == ""
    assert "Optional IP block failed" in caplog.text
    assert "private-address" not in caplog.text

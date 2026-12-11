import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from src.services.scorer import score_transaction
from src.schemas.transaction import TransactionInput
from src.worker import FraudStreamWorker


def test_heuristic_high_risk_is_reachable_and_public_score_has_no_side_effects():
    tx = TransactionInput(payment_id=str(uuid4()), user_id="user", amount=10000, ip="203.0.113.8")
    with patch("src.services.scorer.get_redis", new_callable=AsyncMock) as redis:
        result = asyncio.run(score_transaction(tx))
        assert result.is_fraudulent
        redis.assert_not_called()


def test_database_failure_is_not_acknowledged():
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    worker.redis.incr.return_value = 1
    with patch("src.worker.pending_payment", side_effect=RuntimeError("database unavailable")):
        asyncio.run(worker._process_message("1-0", {"payment_id": str(uuid4())}))
    worker.redis.xack.assert_not_awaited()


def test_dlq_failure_is_not_acknowledged():
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    worker.redis.incr.return_value = 100
    worker.redis.xadd.side_effect = RuntimeError("stream unavailable")
    asyncio.run(worker._process_message("2-0", {"payment_id": "invalid"}))
    worker.redis.xack.assert_not_awaited()


def test_duplicate_approval_does_not_enqueue_from_redis():
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    payment_id = str(uuid4())
    with patch("src.worker.pending_payment", return_value=SimpleNamespace(ip="127.0.0.1")), \
         patch("src.worker.score_transaction", return_value=SimpleNamespace(is_fraudulent=False, score=0.1)), \
         patch("src.worker.update_transaction_status", return_value=False) as update:
        asyncio.run(worker._process_message("3-0", {"payment_id": payment_id, "amount": "0.01"}))
    update.assert_awaited_once_with(payment_id, "approved", 0.1)
    worker.redis.xadd.assert_not_awaited()
    worker.redis.xack.assert_awaited_once()

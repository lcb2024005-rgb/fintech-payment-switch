"""Time only durable worker decisions. Redelivery and instrumentation must be harmless."""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from prometheus_client import REGISTRY

from src.worker import FraudStreamWorker

STAGES = ("publication", "queue", "lookup", "scoring", "commit")


def metrics(suffix):
    return {stage: REGISTRY.get_sample_value("ai_fraud_stage_seconds_" + suffix, {"stage": stage}) or 0
            for stage in STAGES}


def process(message_id, outcome):
    worker = FraudStreamWorker()
    worker.redis = AsyncMock()
    worker.redis.eval.return_value = 0
    payment = SimpleNamespace(ip="unknown", timestamp=1000.9)
    score = SimpleNamespace(is_fraudulent=False, score=0.1)
    with patch("src.worker.pending_payment", return_value=payment), \
         patch("src.worker.score_transaction", return_value=score), \
         patch("src.worker.update_transaction_status", return_value=outcome), \
         patch("src.worker.time_ns", return_value=4_000_000_000), \
         patch("src.worker.perf_counter", side_effect=[10, 10.010, 10.012, 10.032]):
        asyncio.run(worker._process_message(message_id, {"payment_id": str(uuid4()), "timestamp": "0"}))
    # The finalizer gets an empty failure reason, even if a measurement fails.
    worker.redis.eval.assert_awaited_once()
    assert worker.redis.eval.await_args.args[-3] == ""


@pytest.mark.parametrize("decision", ["approved", "blocked"])
def test_clock_boundaries_and_duplicate_decision(decision):
    counts, totals = metrics("count"), metrics("sum")
    process("1500-0", decision)
    process("1800-1", None)
    for stage, elapsed in zip(STAGES, (.5, 2.5, .010, .002, .020), strict=True):
        assert metrics("count")[stage] == counts[stage] + 1
        assert metrics("sum")[stage] - totals[stage] == pytest.approx(elapsed)


@pytest.mark.parametrize("message_id", ["999-0", "4001-1", "bad", "1001-no"])
def test_unordered_clocks_omit_both_wall_clock_stages(message_id):
    counts = metrics("count")
    name = "ai_fraud_timing_skipped_total"
    skipped = REGISTRY.get_sample_value(name) or 0
    process(message_id, "approved")
    assert REGISTRY.get_sample_value(name) == skipped + 1
    for stage in STAGES:
        assert metrics("count")[stage] == counts[stage] + int(stage not in ("publication", "queue"))


def test_broken_metrics_cannot_retry_a_committed_decision(caplog):
    with patch("src.worker.observe_decision", side_effect=RuntimeError("private")):
        process("1500-0", "approved")
    assert "private" not in caplog.text

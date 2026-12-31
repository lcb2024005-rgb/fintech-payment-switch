"""Bounded Prometheus series for the Redis consumer, independent of the HTTP score preview."""
import re

from prometheus_client import Counter, Histogram

_STAGE = Histogram(
    "ai_fraud_stage_seconds",
    "Time per stage of the delivery that committed the fraud decision",
    ["stage"],
    buckets=(.0001, .0005, .001, .0025, .005, .01, .025, .05, .1, .25, .5, 1, 2, 5, 10, 20, 30, 45, 60, 120, 300),
)
_SKIPPED = Counter(
    "ai_fraud_timing_skipped_total",
    "Committed decisions without ordered publication and queue timestamps",
)


def observe_decision(message_id, created_ms, started_ms, lookup, scoring, commit):
    """Only local stages use a monotonic clock. A Redis ID records XADD time in ms."""
    _STAGE.labels("lookup").observe(lookup)
    _STAGE.labels("scoring").observe(scoring)
    _STAGE.labels("commit").observe(commit)
    stream_id = re.fullmatch(r"([0-9]{1,20})-[0-9]{1,20}", message_id)
    if stream_id and created_ms is not None:
        # Match Redis precision so a publication in the same millisecond is valid.
        created = int(created_ms)
        published = int(stream_id[1])
        if created <= published <= started_ms:
            _STAGE.labels("publication").observe((published - created) / 1000)
            _STAGE.labels("queue").observe((started_ms - published) / 1000)
            return
    _SKIPPED.inc()

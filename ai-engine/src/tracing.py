"""Optional OTLP export. Keep stream metadata separate from payment decisions."""
import os
from contextlib import contextmanager

from opentelemetry import trace
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

_tracer = None
_propagator = TraceContextTextMapPropagator()
if os.getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    _provider = TracerProvider(resource=Resource({"service.name": os.getenv("OTEL_SERVICE_NAME", "ai-engine")}))
    _provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(timeout=3), schedule_delay_millis=1000))
    _tracer = _provider.get_tracer("switch")


@contextmanager
def decision_span(parent):
    if _tracer is None:
        yield
        return
    carrier = {"traceparent": parent} if isinstance(parent, str) and len(parent) == 55 else {}
    with _tracer.start_as_current_span("fraud.decide", context=_propagator.extract(carrier),
                                       record_exception=False, set_status_on_exception=False) as span:
        try:
            yield
        except Exception:
            span.set_status(trace.StatusCode.ERROR)
            raise


def current_parent():
    carrier = {}
    if _tracer is not None:
        _propagator.inject(carrier)
    return carrier.get("traceparent")


def mark_failure():
    if _tracer is not None:
        trace.get_current_span().set_status(trace.StatusCode.ERROR)

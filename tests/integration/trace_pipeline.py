"""Run the simulated pipeline through a loopback OTLP sink. No external collector."""
import json
import os
import subprocess
import sys
import threading
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)

spans = defaultdict(dict)
lock = threading.Lock()


def record(trace_id, span_id, parent, name, service):
    with lock:
        spans[trace_id][span_id] = (parent, name, service)


class Sink(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path != "/verified":
            return self.send_error(404)
        with lock:
            response = json.dumps(sorted(complete_traces())).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)

    def do_POST(self):
        if self.path != "/v1/traces":
            return self.send_error(404)
        if self.headers.get("Transfer-Encoding") == "chunked":
            chunks = []
            while size := int(self.rfile.readline().split(b";")[0], 16):
                chunks.append(self.rfile.read(size))
                self.rfile.read(2)
            self.rfile.readline()
            payload = b"".join(chunks)
        else:
            payload = self.rfile.read(int(self.headers["Content-Length"]))
        mime = self.headers.get_content_type()
        if mime == "application/json":
            for resource in json.loads(payload)["resourceSpans"]:
                service = next(item["value"]["stringValue"] for item in resource["resource"]["attributes"]
                               if item["key"] == "service.name")
                for scope in resource["scopeSpans"]:
                    for span in scope["spans"]:
                        record(span["traceId"], span["spanId"], span.get("parentSpanId"), span["name"], service)
            response = b"{}"
        elif mime == "application/x-protobuf":
            message = ExportTraceServiceRequest.FromString(payload)
            for resource in message.resource_spans:
                service = next(item.value.string_value for item in resource.resource.attributes
                               if item.key == "service.name")
                for scope in resource.scope_spans:
                    for span in scope.spans:
                        record(span.trace_id.hex(), span.span_id.hex(), span.parent_span_id.hex(), span.name, service)
            response = b""
        else:
            return self.send_error(415)
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)


def main():
    with ThreadingHTTPServer(("127.0.0.1", 0), Sink) as server:
        env = dict(os.environ, PYTHON=sys.executable, TEST_PROVIDER="simulated",
                   TEST_TRACE_PORT=str(server.server_port),
                   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=f"http://127.0.0.1:{server.server_port}/v1/traces")
        env.pop("OTEL_SERVICE_NAME", None)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            subprocess.run(["node", "--test", "tests/integration/pipeline.test.cjs"], env=env,
                           cwd=Path(__file__).resolve().parents[2], check=True, timeout=100)
        finally:
            server.shutdown()
    print(f"Captured {len(spans)} traces with {len(complete_traces())} complete six-span payment chains")


def complete_traces():
    expected = [("accept.payment", "gateway"), ("dispatch.fraud_check", "streams"),
                ("fraud.decide", "ai-engine"), ("dispatch.charge", "charges"),
                ("dispatch.settlement", "streams"), ("ledger.settle", "ledger-service")]
    verified = set()
    for trace_id, events in spans.items():
        for span_id, (_, name, _) in events.items():
            if name != "ledger.settle":
                continue
            chain = []
            while span_id and span_id in events and len(chain) <= len(expected):
                span_id, operation, service = events[span_id]
                chain.append((operation, service))
            if list(reversed(chain)) == expected and not span_id:
                verified.add(trace_id)
    return verified


if __name__ == "__main__":
    main()

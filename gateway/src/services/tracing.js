// Carry only W3C traceparent across the durable outbox. Public HTTP headers
// never select a trace, and baggage, amounts, IDs and error messages stay local.
const { AsyncLocalStorage } = require('node:async_hooks');
const { ROOT_CONTEXT, SpanStatusCode, trace, defaultTextMapGetter, defaultTextMapSetter } = require('@opentelemetry/api');
const storage = new AsyncLocalStorage();
let provider, propagator, tracer;
if (process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) {
  const { TracerProvider, BatchSpanProcessor } = require('@opentelemetry/sdk-trace');
  const { W3CTraceContextPropagator } = require('@opentelemetry/core');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { resourceFromAttributes } = require('@opentelemetry/resources');
  const service = process.env.OTEL_SERVICE_NAME || process.env.DISPATCH_LANE || 'gateway';
  provider = new TracerProvider({
    resource: resourceFromAttributes({'service.name':service}),
    spanProcessors:[new BatchSpanProcessor({
      exporter:new OTLPTraceExporter({timeoutMillis:3000}), scheduledDelayMillis:1000,
    })],
  });
  propagator = new W3CTraceContextPropagator();
  tracer = provider.getTracer('switch');
}

function carrier() {
  const active = storage.getStore();
  if (!active) return {};
  const headers = {};
  propagator.inject(active.context,headers,defaultTextMapSetter);
  return headers;
}

function failed() {
  storage.getStore()?.span.setStatus({code:SpanStatusCode.ERROR});
}

async function run(name, traceparent, operation) {
  if (!tracer) return operation();
  const parent = typeof traceparent === 'string' && traceparent.length===55
    ? propagator.extract(ROOT_CONTEXT,{traceparent},defaultTextMapGetter) : ROOT_CONTEXT;
  const span = tracer.startSpan(name,{},parent);
  return storage.run({span,context:trace.setSpan(parent,span)},async ()=>{
    try {
      return await operation();
    } catch (error) {
      failed();
      throw error;
    } finally {
      span.end();
    }
  });
}

async function shutdown() {
  // Export failures must not interrupt database and Redis shutdown.
  await provider?.shutdown().catch(() => process.emitWarning('Trace flush failed'));
}

module.exports = {run,carrier,failed,shutdown};

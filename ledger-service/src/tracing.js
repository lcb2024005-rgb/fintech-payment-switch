// A consumer span is diagnostic only. Its parent never supplies settlement data.
const { ROOT_CONTEXT, defaultTextMapGetter, SpanStatusCode } = require('@opentelemetry/api');
let provider, propagator, tracer;
if (process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) {
  const { TracerProvider, BatchSpanProcessor } = require('@opentelemetry/sdk-trace');
  const { W3CTraceContextPropagator } = require('@opentelemetry/core');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { resourceFromAttributes } = require('@opentelemetry/resources');
  provider = new TracerProvider({
    resource:resourceFromAttributes({'service.name':process.env.OTEL_SERVICE_NAME || 'ledger-service'}),
    spanProcessors:[new BatchSpanProcessor({
      exporter:new OTLPTraceExporter({timeoutMillis:3000}), scheduledDelayMillis:1000,
    })],
  });
  propagator = new W3CTraceContextPropagator();
  tracer = provider.getTracer('switch');
}

async function settle(traceparent, operation) {
  if (!tracer) return operation();
  const parent = typeof traceparent === 'string' && traceparent.length===55
    ? propagator.extract(ROOT_CONTEXT,{traceparent},defaultTextMapGetter) : ROOT_CONTEXT;
  const span = tracer.startSpan('ledger.settle',{},parent);
  try {
    const result = await operation();
    if (!result) span.setStatus({code:SpanStatusCode.ERROR});
    return result;
  } catch (error) {
    span.setStatus({code:SpanStatusCode.ERROR});
    throw error;
  } finally {
    span.end();
  }
}
async function shutdown() {
  await provider?.shutdown().catch(() => process.emitWarning('Trace flush failed'));
}
module.exports = {settle,shutdown};

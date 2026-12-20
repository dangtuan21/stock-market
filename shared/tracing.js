'use strict';
// Load this module FIRST in every service (before express/http are required)
// so OpenTelemetry can patch Node's http server and fetch (undici) client.
// Spans are exported over OTLP/HTTP to Jaeger.
//
// What you get per request:
//   - one SERVER span for each incoming request (named "GET /stocks" etc.)
//   - one CLIENT span for each outgoing fetch() to another service
//   - the W3C `traceparent` header is injected on outgoing calls and read on
//     incoming ones, which stitches all services into a single trace
//
// Env:
//   OTEL_SERVICE_NAME            name shown in Jaeger (each service sets a default)
//   OTEL_EXPORTER_OTLP_ENDPOINT  default http://localhost:4318
//   OTEL_SDK_DISABLED=true       turn tracing off

if (process.env.OTEL_SDK_DISABLED !== 'true') {
  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { UndiciInstrumentation } = require('@opentelemetry/instrumentation-undici');

  const TRACED_PATHS = /^\/(api|stocks|prices|circuit|uploads|jobs)/; // skip /health and static files

  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => !TRACED_PATHS.test(req.url || '') }),
      new UndiciInstrumentation(),
    ],
  });

  sdk.start();

  const shutdown = () => sdk.shutdown().finally(() => process.exit(0));
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

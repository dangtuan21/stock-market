'use strict';
const pino = require('pino');
const { trace } = require('@opentelemetry/api');

/**
 * JSON logger. Every line logged inside a request carries the active
 * trace_id/span_id, so you can grep logs from all services by trace id
 * and jump to the same trace in Jaeger.
 */
function createLogger(service) {
  return pino({
    name: service,
    level: process.env.LOG_LEVEL || 'info',
    base: { service },
    mixin() {
      const span = trace.getActiveSpan();
      if (!span) return {};
      const { traceId, spanId } = span.spanContext();
      return { trace_id: traceId, span_id: spanId };
    },
  });
}

module.exports = { createLogger };

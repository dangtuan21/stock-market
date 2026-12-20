'use strict';
const { trace } = require('@opentelemetry/api');

/** Name the server span, log each request, and return the trace id to the caller in `x-trace-id`. */
function requestLogger(logger) {
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    const span = trace.getActiveSpan();
    span?.updateName(`${req.method} ${req.path}`);
    const traceId = span?.spanContext().traceId;
    if (traceId) res.setHeader('x-trace-id', traceId);
    res.on('finish', () => {
      if (req.path === '/health') return;
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      logger.info({ trace_id: traceId, method: req.method, path: req.originalUrl, status: res.statusCode, ms: Math.round(ms) }, 'request');
    });
    next();
  };
}

module.exports = { requestLogger };

'use strict';
const CircuitBreaker = require('opossum');
const { trace } = require('@opentelemetry/api');
const { retry } = require('./resilience');

/**
 * Generic resilient caller: retry (with backoff + jitter) inside a circuit
 * breaker. The per-attempt timeout lives in requestJson.
 *
 *   const files = createResilientCaller({ name: 'file-service', logger });
 *   await files.call(() => requestJson(url, { timeoutMs: 2000 }));
 *
 * When the breaker is open, call() rejects at once with code EOPENBREAKER.
 */
function createResilientCaller({
  name,
  logger,
  retries = 2,
  baseDelayMs = 100,
  resetTimeoutMs = 10000,
  volumeThreshold = 3,
  errorThresholdPercentage = 50,
  overallTimeoutMs = 15000,
} = {}) {
  const breaker = new CircuitBreaker(
    (fn) =>
      retry(fn, {
        retries,
        baseDelayMs,
        onRetry: (err, attempt, delay) => {
          trace.getActiveSpan()?.addEvent(`${name}.retry`, { attempt, delayMs: delay, error: err.message });
          logger.warn({ attempt, delayMs: delay, error: err.message }, `retrying ${name}`);
        },
      }),
    {
      timeout: overallTimeoutMs,
      errorThresholdPercentage,
      volumeThreshold,
      resetTimeout: resetTimeoutMs,
      // 4xx means the request was bad, not that the service is unhealthy.
      errorFilter: (err) => err.status >= 400 && err.status < 500,
    },
  );
  breaker.on('open', () => logger.error(`circuit OPEN: ${name} calls now fail fast`));
  breaker.on('halfOpen', () => logger.warn(`circuit HALF_OPEN: sending a trial request to ${name}`));
  breaker.on('close', () => logger.info(`circuit CLOSED: ${name} healthy again`));

  return {
    call: (fn) => breaker.fire(fn),
    state: () => (breaker.opened ? 'OPEN' : breaker.halfOpen ? 'HALF_OPEN' : 'CLOSED'),
    breaker,
  };
}

module.exports = { createResilientCaller };

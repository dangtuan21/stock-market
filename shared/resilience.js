'use strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Errors worth retrying: timeouts, network failures, and 5xx/429 responses. */
function isRetryable(err) {
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  if (err.status) return err.status >= 500 || err.status === 429;
  return true; // connection refused, reset, DNS, ...
}

/**
 * Retry fn with exponential backoff and full jitter.
 * attempt n waits random(0, min(maxDelayMs, baseDelayMs * 2^n)).
 */
async function retry(fn, { retries = 2, baseDelayMs = 100, maxDelayMs = 1000, onRetry, shouldRetry = isRetryable } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !shouldRetry(err)) throw err;
      const delay = Math.round(Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** attempt));
      onRetry?.(err, attempt + 1, delay);
      await sleep(delay);
    }
  }
}

module.exports = { retry, isRetryable, sleep };

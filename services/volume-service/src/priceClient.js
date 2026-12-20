'use strict';
const CircuitBreaker = require('opossum');
const { trace } = require('@opentelemetry/api');
const { requestJson, retry, readTable, writeTable } = require('@stock-market/shared');

/**
 * Client for price-service, with resiliency in layers (inside -> out):
 *
 *   1. timeout   every HTTP attempt is aborted after `timeoutMs`
 *   2. retry     up to `retries` extra attempts, exponential backoff + jitter,
 *                only for timeouts, network errors and 5xx
 *   3. breaker   opossum circuit breaker: after enough failures it OPENS and
 *                calls fail fast without touching price-service; after
 *                `resetTimeoutMs` it lets one trial call through (HALF_OPEN)
 *   4. fallback  when the call fails or the breaker is open, serve the last
 *                known prices from a local cache (a text file), marked stale
 */
function createPriceClient({
  baseUrl,
  logger,
  cacheFile,
  timeoutMs = 800,
  retries = 2,
  baseDelayMs = 100,
  resetTimeoutMs = 10000,
  volumeThreshold = 3,
  errorThresholdPercentage = 50,
} = {}) {
  const cache = new Map(); // symbol -> { symbol, price, currency, asOf }

  async function loadCache() {
    if (!cacheFile) return;
    try {
      for (const row of await readTable(cacheFile)) {
        cache.set(row.symbol, { ...row, price: Number(row.price) });
      }
      logger.info({ entries: cache.size }, 'loaded price cache');
    } catch (err) {
      if (err.code !== 'ENOENT') logger.warn({ err }, 'could not read price cache');
    }
  }

  async function saveCache() {
    if (!cacheFile) return;
    try {
      await writeTable(cacheFile, ['symbol', 'price', 'currency', 'asOf'], [...cache.values()]);
    } catch (err) {
      logger.warn({ err }, 'could not write price cache');
    }
  }

  // Layers 1 + 2: one logical call = up to (retries + 1) HTTP attempts.
  async function fetchPrices(symbols) {
    const url = `${baseUrl}/prices?symbols=${encodeURIComponent(symbols.join(','))}`;
    const { data } = await retry(
      (attempt) => {
        trace.getActiveSpan()?.addEvent('price.attempt', { attempt });
        return requestJson(url, { timeoutMs });
      },
      {
        retries,
        baseDelayMs,
        onRetry: (err, attempt, delay) => {
          trace.getActiveSpan()?.addEvent('price.retry', { attempt, delayMs: delay, error: err.message });
          logger.warn({ attempt, delayMs: delay, error: err.message }, 'retrying price-service');
        },
      },
    );
    for (const p of data.prices) cache.set(p.symbol, p);
    saveCache(); // fire and forget
    return { prices: data.prices, source: 'live' };
  }

  // Layer 3: circuit breaker around the retrying call.
  const breaker = new CircuitBreaker(fetchPrices, {
    // Overall budget for all attempts; per-attempt timeouts are in requestJson.
    timeout: (timeoutMs + 1000) * (retries + 1),
    errorThresholdPercentage,
    volumeThreshold,
    resetTimeout: resetTimeoutMs,
    rollingCountTimeout: 10000,
    rollingCountBuckets: 10,
    // 4xx means *we* sent a bad request; it says nothing about price-service health.
    errorFilter: (err) => err.status >= 400 && err.status < 500,
  });

  // Layer 4: fallback to cached prices.
  breaker.fallback((symbols, err) => {
    const reason = err?.code === 'EOPENBREAKER' ? 'circuit open' : err?.message || 'unknown error';
    trace.getActiveSpan()?.addEvent('price.fallback', { reason });
    logger.warn({ reason, symbols: symbols.length }, 'serving cached prices (fallback)');
    const prices = symbols.filter((s) => cache.has(s)).map((s) => ({ ...cache.get(s), stale: true }));
    return { prices, source: 'cache', reason };
  });

  breaker.on('open', () => logger.error({ resetTimeoutMs }, 'circuit OPEN: price-service calls now fail fast'));
  breaker.on('halfOpen', () => logger.warn('circuit HALF_OPEN: sending a trial request to price-service'));
  breaker.on('close', () => logger.info('circuit CLOSED: price-service healthy again'));

  return {
    loadCache,
    getPrices: (symbols) => breaker.fire(symbols),
    state: () => (breaker.opened ? 'OPEN' : breaker.halfOpen ? 'HALF_OPEN' : 'CLOSED'),
    stats: () => breaker.stats,
    breaker,
  };
}

module.exports = { createPriceClient };

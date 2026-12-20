'use strict';
const path = require('node:path');
const express = require('express');
const { trace } = require('@opentelemetry/api');
const { createLogger, readTable, requestLogger } = require('@stock-market/shared');
const { createPriceClient } = require('./priceClient');

const dataDir = path.join(__dirname, '..', 'data');

async function createApp({
  priceServiceUrl = process.env.PRICE_SERVICE_URL || 'http://localhost:3002',
  stocksFile = process.env.STOCKS_FILE || path.join(dataDir, 'stocks.txt'),
  cacheFile = process.env.PRICE_CACHE_FILE ?? path.join(dataDir, 'price-cache.txt'),
  priceClientOptions = {},
} = {}) {
  const logger = createLogger('volume-service');
  const prices = createPriceClient({
    baseUrl: priceServiceUrl,
    logger,
    cacheFile,
    timeoutMs: Number(process.env.PRICE_TIMEOUT_MS || 800),
    retries: Number(process.env.PRICE_RETRIES ?? 2),
    resetTimeoutMs: Number(process.env.BREAKER_RESET_MS || 10000),
    ...priceClientOptions,
  });
  await prices.loadCache();

  const app = express();
  app.use(requestLogger(logger));

  app.get('/health', (req, res) => res.json({ status: 'ok', priceCircuit: prices.state() }));

  app.get('/circuit', (req, res) => {
    const { fires, successes, failures, timeouts, rejects, fallbacks } = prices.stats();
    res.json({ state: prices.state(), stats: { fires, successes, failures, timeouts, rejects, fallbacks } });
  });

  // GET /stocks?symbols=AAPL,MSFT   (no symbols = all stocks)
  app.get('/stocks', async (req, res, next) => {
    try {
      const wanted = String(req.query.symbols || '')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

      const rows = await readTable(stocksFile);
      const stocks = wanted.length ? rows.filter((r) => wanted.includes(r.symbol)) : rows;
      const found = new Set(stocks.map((s) => s.symbol));
      const missing = wanted.filter((s) => !found.has(s));

      // One batched call to price-service for the whole list.
      const priceResult = stocks.length
        ? await prices.getPrices(stocks.map((s) => s.symbol))
        : { prices: [], source: 'live' };
      const bySymbol = new Map(priceResult.prices.map((p) => [p.symbol, p]));

      const result = stocks.map((s) => {
        const p = bySymbol.get(s.symbol);
        return {
          symbol: s.symbol,
          name: s.name,
          sector: s.sector,
          volume: Number(s.volume),
          price: p?.price ?? null,
          currency: p?.currency ?? null,
          priceAsOf: p?.asOf ?? null,
          stale: Boolean(p?.stale),
        };
      });

      const span = trace.getActiveSpan();
      span?.setAttribute('stock.price.source', priceResult.source);
      span?.setAttribute('stock.circuit.state', prices.state());

      res.json({
        stocks: result,
        missing,
        meta: {
          priceSource: priceResult.source,
          priceError: priceResult.reason,
          circuit: prices.state(),
          traceId: span?.spanContext().traceId,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  app.use((err, req, res, _next) => {
    logger.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal error' });
  });

  return { app, logger, prices };
}

module.exports = { createApp };

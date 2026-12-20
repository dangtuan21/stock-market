'use strict';
const path = require('node:path');
const express = require('express');
const { trace } = require('@opentelemetry/api');
const { createLogger, readTable, requestLogger } = require('@stock-market/shared');

const DATA_FILE = process.env.PRICES_FILE || path.join(__dirname, '..', 'data', 'prices.txt');

function createApp({ dataFile = DATA_FILE } = {}) {
  const logger = createLogger('price-service');
  const app = express();
  app.use(requestLogger(logger));

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // GET /prices?symbols=AAPL,MSFT
  app.get('/prices', async (req, res, next) => {
    try {
      const span = trace.getActiveSpan();
      const wanted = parseSymbols(req.query.symbols);
      const rows = await readTable(dataFile);
      const prices = rows
        .filter((r) => wanted.length === 0 || wanted.includes(r.symbol))
        .map((r) => ({
          symbol: r.symbol,
          price: jitter(Number(r.price)),
          currency: r.currency,
          asOf: new Date().toISOString(),
        }));
      const found = new Set(prices.map((p) => p.symbol));
      const missing = wanted.filter((s) => !found.has(s));

      span?.setAttribute('stock.symbols.requested', wanted.length);
      span?.setAttribute('stock.symbols.found', prices.length);
      logger.info({ requested: wanted.length, found: prices.length, missing }, 'served prices');
      res.json({ prices, missing });
    } catch (err) {
      next(err);
    }
  });

  app.use((err, req, res, _next) => {
    logger.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal error' });
  });

  return { app, logger };
}

function parseSymbols(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

// +/- 1% random move so prices look alive.
function jitter(price) {
  return Math.round(price * (1 + (Math.random() - 0.5) * 0.02) * 100) / 100;
}

module.exports = { createApp, parseSymbols };

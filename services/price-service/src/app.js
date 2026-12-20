'use strict';
const path = require('node:path');
const express = require('express');
const { trace } = require('@opentelemetry/api');
const { createLogger, readTable, requestLogger, sleep } = require('@stock-market/shared');

const DATA_FILE = process.env.PRICES_FILE || path.join(__dirname, '..', 'data', 'prices.txt');

function createApp({ dataFile = DATA_FILE } = {}) {
  const logger = createLogger('price-service');
  const app = express();
  app.use(express.json());
  app.use(requestLogger(logger));

  // Chaos settings: injected latency and failure rate, changeable at runtime.
  const chaos = { delayMs: 0, errorRate: 0, down: false };

  app.get('/health', (req, res) => {
    if (chaos.down) return res.status(503).json({ status: 'down', chaos });
    res.json({ status: 'ok', chaos });
  });

  app.get('/chaos', (req, res) => res.json(chaos));

  // POST /chaos {"delayMs": 1500, "errorRate": 0.5, "down": false}
  app.post('/chaos', (req, res) => {
    const { delayMs, errorRate, down } = req.body || {};
    if (delayMs !== undefined) chaos.delayMs = clamp(Number(delayMs) || 0, 0, 30000);
    if (errorRate !== undefined) chaos.errorRate = clamp(Number(errorRate) || 0, 0, 1);
    if (down !== undefined) chaos.down = Boolean(down);
    logger.warn({ chaos }, 'chaos settings changed');
    res.json(chaos);
  });

  app.delete('/chaos', (req, res) => {
    Object.assign(chaos, { delayMs: 0, errorRate: 0, down: false });
    logger.info('chaos cleared');
    res.json(chaos);
  });

  // GET /prices?symbols=AAPL,MSFT
  app.get('/prices', async (req, res, next) => {
    try {
      const span = trace.getActiveSpan();
      if (chaos.delayMs) {
        span?.addEvent('chaos.delay', { delayMs: chaos.delayMs });
        await sleep(chaos.delayMs);
      }
      if (chaos.down || Math.random() < chaos.errorRate) {
        span?.addEvent('chaos.error');
        logger.error({ chaos }, 'chaos: failing request on purpose');
        return res.status(503).json({ error: 'price-service unavailable (chaos)' });
      }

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

  return { app, logger, chaos };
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

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

module.exports = { createApp, parseSymbols };

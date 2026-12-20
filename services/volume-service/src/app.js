'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { trace } = require('@opentelemetry/api');
const { createLogger, readTable, writeTable, createLock, requestJson, createResilientCaller, requestLogger } = require('@stock-market/shared');
const { createPriceClient } = require('./priceClient');

const dataDir = path.join(__dirname, '..', 'data');

async function createApp({
  priceServiceUrl = process.env.PRICE_SERVICE_URL || 'http://localhost:3002',
  fileServiceUrl = process.env.FILE_SERVICE_URL || 'http://localhost:3003',
  stocksFile = process.env.STOCKS_FILE || path.join(dataDir, 'stocks.txt'),
  cacheFile = process.env.PRICE_CACHE_FILE ?? path.join(dataDir, 'price-cache.txt'),
  priceClientOptions = {},
  fileClientOptions = {},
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

  // Calls to file-service get the same protection: per-attempt timeout,
  // retry with backoff, circuit breaker.
  const files = createResilientCaller({ name: 'file-service', logger, retries: 2, ...fileClientOptions });
  const stocksLock = createLock();

  const app = express();
  app.use(requestLogger(logger));

  app.get('/health', (req, res) => res.json({ status: 'ok', priceCircuit: prices.state() }));

  app.get('/circuit', (req, res) => {
    const { fires, successes, failures, timeouts, rejects, fallbacks } = prices.stats();
    res.json({
      state: prices.state(),
      stats: { fires, successes, failures, timeouts, rejects, fallbacks },
      fileService: files.state(),
    });
  });

  // ---- Async upload: volume-service is the public entry point, file-service does the work ----

  // POST /uploads?email=...&filename=...   (body: CSV file)  ->  202 { jobId, statusUrl }
  app.post('/uploads', express.text({ type: () => true, limit: process.env.MAX_UPLOAD_SIZE || '20mb' }), async (req, res) => {
    // One key per upload, reused on every retry, so file-service creates the
    // job only once even if a retry happens after the first attempt succeeded.
    const idempotencyKey = req.get('idempotency-key') || randomUUID();
    const qs = new URLSearchParams({ email: req.query.email || '', filename: req.query.filename || 'upload.csv' });
    try {
      const { data } = await files.call(() =>
        requestJson(`${fileServiceUrl}/jobs?${qs}`, {
          method: 'POST',
          body: typeof req.body === 'string' ? req.body : '',
          headers: { 'idempotency-key': idempotencyKey },
          timeoutMs: 5000,
        }),
      );
      const statusUrl = `/uploads/${data.jobId}`;
      res.status(202).location(statusUrl).json({ ...data, statusUrl });
    } catch (err) {
      uploadError(res, err);
    }
  });

  // GET /uploads/:jobId  ->  PENDING | PROCESSING (with progress) | OK | FAIL
  app.get('/uploads/:jobId', async (req, res) => {
    try {
      const { data } = await files.call(() =>
        requestJson(`${fileServiceUrl}/jobs/${encodeURIComponent(req.params.jobId)}`, { timeoutMs: 2000 }),
      );
      res.json(data);
    } catch (err) {
      uploadError(res, err);
    }
  });

  function uploadError(res, err) {
    if (err.status && err.status < 500) return res.status(err.status).json(err.body || { error: err.message });
    const open = err.code === 'EOPENBREAKER';
    logger.error({ error: err.message }, 'file-service call failed');
    res.status(503).json({ error: open ? 'file-service unavailable (circuit open), try again shortly' : `file-service unavailable: ${err.message}` });
  }

  // POST /stocks/import { rows: [{symbol, name, sector, volume}] }
  // Called by file-service once a file is valid. volume-service owns stocks.txt,
  // so it is the only service that writes it. Existing symbols are updated.
  app.post('/stocks/import', express.json({ limit: '50mb' }), async (req, res, next) => {
    try {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
      if (!rows) return res.status(400).json({ error: 'body must be { rows: [...] }' });
      const result = await stocksLock(async () => {
        const existing = await readTable(stocksFile);
        const bySymbol = new Map(existing.map((r) => [r.symbol, r]));
        let inserted = 0;
        let updated = 0;
        for (const r of rows) {
          if (bySymbol.has(r.symbol)) updated++;
          else inserted++;
          bySymbol.set(r.symbol, { symbol: r.symbol, name: r.name, sector: r.sector, volume: r.volume });
        }
        await writeTable(stocksFile, ['symbol', 'name', 'sector', 'volume'], [...bySymbol.values()]);
        return { inserted, updated, total: bySymbol.size };
      });
      logger.info(result, 'imported stocks');
      res.json(result);
    } catch (err) {
      next(err);
    }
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

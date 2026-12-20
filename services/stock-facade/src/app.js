'use strict';
const path = require('node:path');
const express = require('express');
const { createLogger, requestJson, requestLogger } = require('@stock-market/shared');

/**
 * The UI. Serves a static page and a thin backend-for-frontend (/api/*).
 * The browser talks only to stock-facade; stock-facade calls volume-service,
 * which calls price-service. The trace starts here.
 */
function createApp({
  volumeServiceUrl = process.env.VOLUME_SERVICE_URL || 'http://localhost:3001',
  jaegerUiUrl = process.env.JAEGER_UI_URL || 'http://localhost:16686',
  mailUiUrl = process.env.MAIL_UI_URL || 'http://localhost:8025',
} = {}) {
  const logger = createLogger('stock-facade');
  const app = express();
  app.use(requestLogger(logger));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/api/config', (req, res) => res.json({ jaegerUiUrl, mailUiUrl }));

  // Generous timeout: volume-service has its own retries + fallback inside.
  const forward = (fn) => async (req, res) => {
    try {
      const { data, status } = await fn(req);
      res.status(status).json(data);
    } catch (err) {
      logger.error({ error: err.message }, 'upstream call failed');
      res.status(err.status || 502).json({ error: err.message, upstream: err.body });
    }
  };

  app.get(
    '/api/stocks',
    forward((req) =>
      requestJson(`${volumeServiceUrl}/stocks?symbols=${encodeURIComponent(req.query.symbols || '')}`, {
        timeoutMs: 10000,
      }),
    ),
  );
  app.get('/api/circuit', forward(() => requestJson(`${volumeServiceUrl}/circuit`, { timeoutMs: 2000 })));

  // Async upload. POST answers 202 + jobId right away; the browser then polls GET.
  app.post(
    '/api/uploads',
    express.text({ type: () => true, limit: process.env.MAX_UPLOAD_SIZE || '20mb' }),
    forward(async (req) => {
      const qs = new URLSearchParams({ email: req.query.email || '', filename: req.query.filename || 'upload.csv' });
      const result = await requestJson(`${volumeServiceUrl}/uploads?${qs}`, {
        method: 'POST',
        body: typeof req.body === 'string' ? req.body : '',
        timeoutMs: 15000,
      });
      result.data.statusUrl = `/api/uploads/${result.data.jobId}`;
      return result;
    }),
  );
  app.get(
    '/api/uploads/:jobId',
    forward((req) => requestJson(`${volumeServiceUrl}/uploads/${encodeURIComponent(req.params.jobId)}`, { timeoutMs: 5000 })),
  );

  return { app, logger };
}

module.exports = { createApp };

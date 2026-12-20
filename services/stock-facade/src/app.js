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
} = {}) {
  const logger = createLogger('stock-facade');
  const app = express();
  app.use(requestLogger(logger));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/api/config', (req, res) => res.json({ jaegerUiUrl }));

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

  return { app, logger };
}

module.exports = { createApp };

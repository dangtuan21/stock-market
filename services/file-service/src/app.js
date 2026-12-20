'use strict';
const path = require('node:path');
const express = require('express');
const { context, propagation, trace } = require('@opentelemetry/api');
const { createLogger, requestLogger } = require('@stock-market/shared');
const { createJobStore } = require('./jobStore');
const { createMailer } = require('./mailer');
const { createWorker } = require('./worker');

const MAX_UPLOAD = process.env.MAX_UPLOAD_SIZE || '20mb';

async function createApp({
  dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data'),
  volumeServiceUrl = process.env.VOLUME_SERVICE_URL || 'http://localhost:3001',
  mailer = createMailer(),
  workerOptions = {},
} = {}) {
  const logger = createLogger('file-service');
  const store = createJobStore(dataDir);
  await store.init();

  const worker = createWorker({
    store,
    mailer,
    logger,
    volumeServiceUrl,
    pollMs: Number(process.env.WORKER_POLL_MS || 1000),
    rowDelayMs: Number(process.env.PROCESS_ROW_DELAY_MS || 0),
    ...workerOptions,
  });
  await worker.recover();

  const app = express();
  app.use(requestLogger(logger));

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // POST /jobs?email=me@example.com&filename=tickers.csv   (body: the CSV file)
  // Saves the file, queues a job and answers 202 right away. The work happens later.
  app.post('/jobs', express.text({ type: () => true, limit: MAX_UPLOAD }), async (req, res, next) => {
    try {
      const content = typeof req.body === 'string' ? req.body : '';
      if (!content.trim()) return res.status(400).json({ error: 'empty file' });
      const email = String(req.query.email || '').trim();
      if (email && !/^[^\s@|]+@[^\s@|]+$/.test(email)) return res.status(400).json({ error: `invalid email "${email}"` });

      // Remember the trace so the background worker can continue it.
      const carrier = {};
      propagation.inject(context.active(), carrier);

      const { job, created } = await store.create({
        content,
        email,
        filename: path.basename(String(req.query.filename || 'upload.csv')),
        idempotencyKey: req.get('idempotency-key'),
        traceparent: carrier.traceparent,
      });
      trace.getActiveSpan()?.setAttribute('job.id', job.jobId);
      logger.info({ jobId: job.jobId, created, bytes: content.length }, created ? 'upload queued' : 'duplicate upload, returning existing job');
      res
        .status(202)
        .location(`/jobs/${job.jobId}`)
        .json({ jobId: job.jobId, status: job.status, statusUrl: `/jobs/${job.jobId}` });
    } catch (err) {
      next(err);
    }
  });

  // GET /jobs/:jobId  ->  status, progress, and errors once it has failed
  app.get('/jobs/:jobId', async (req, res, next) => {
    try {
      const job = await store.get(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'job not found' });
      res.json(await publicView(job));
    } catch (err) {
      next(err);
    }
  });

  async function publicView(job) {
    const { idempotencyKey, traceparent, ...view } = job;
    if (job.status === 'OK' || job.status === 'FAIL') {
      const result = await store.readResult(job.jobId);
      if (result?.errors) view.errors = result.errors;
      if (result?.imported) view.imported = result.imported;
    }
    return view;
  }

  app.use((err, req, res, _next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: `file is larger than ${MAX_UPLOAD}` });
    logger.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'internal error' });
  });

  return { app, logger, store, worker };
}

module.exports = { createApp };

'use strict';
const fs = require('node:fs/promises');
const { context, propagation, trace, ROOT_CONTEXT, SpanStatusCode } = require('@opentelemetry/api');
const { requestJson, retry, sleep, createResilientCaller } = require('@stock-market/shared');
const { readCsv, validateRow } = require('./csv');

const tracer = trace.getTracer('file-service');

/**
 * Background worker. Runs inside file-service, separate from any HTTP request.
 * jobs.txt doubles as the queue: the worker polls it for work, so no message
 * broker is needed, and nothing is lost on restart because the queue is on disk.
 *
 * Each loop it does one thing, in this order:
 *   1. send a pending result email (the "outbox")
 *   2. process the oldest PENDING job
 */
function createWorker({
  store,
  mailer,
  logger,
  volumeServiceUrl,
  pollMs = 1000,
  rowDelayMs = 0,
  progressEveryMs = 500,
  emailRetries = 3,
  emailBaseDelayMs = 500,
  importTimeoutMs = 5000,
}) {
  const volume = createResilientCaller({ name: 'volume-service', logger, retries: 2 });
  let running = false;
  let timer = null;
  let busy = null;

  // Continue the trace of the upload request that created the job, so the
  // background work shows up in Jaeger under the same trace id.
  function inJobTrace(job, name, fn) {
    const parent = job.traceparent ? propagation.extract(ROOT_CONTEXT, { traceparent: job.traceparent }) : ROOT_CONTEXT;
    return tracer.startActiveSpan(name, { attributes: { 'job.id': job.jobId } }, parent, async (span) => {
      try {
        return await fn(span);
      } catch (err) {
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw err;
      } finally {
        span.end();
      }
    });
  }

  async function processJob(job) {
    await inJobTrace(job, 'upload.process', async (span) => {
      logger.info({ jobId: job.jobId, filename: job.filename }, 'processing upload');
      const text = await fs.readFile(store.uploadPath(job.jobId), 'utf8');
      const { headerError, rows } = readCsv(text);
      job = await store.update(job.jobId, { status: 'PROCESSING', totalRows: rows.length, processedRows: 0, message: 'Validating rows' });

      // All or nothing: validate every row first, collect every error.
      const errors = headerError ? [headerError] : [];
      if (!headerError && rows.length === 0) errors.push({ line: 2, message: 'file has a header but no data rows' });
      const valid = [];
      const seen = new Map();
      let lastProgress = Date.now();
      if (!headerError) {
        for (const [i, r] of rows.entries()) {
          const res = validateRow(r, seen);
          if (res.errors) errors.push(...res.errors);
          else valid.push(res.row);
          if (rowDelayMs) await sleep(rowDelayMs); // stands in for slow per-row work
          if (Date.now() - lastProgress >= progressEveryMs) {
            lastProgress = Date.now();
            await store.update(job.jobId, { processedRows: i + 1, errorCount: errors.length });
          }
        }
      }
      span.setAttribute('upload.rows', rows.length);
      span.setAttribute('upload.errors', errors.length);

      if (errors.length) {
        await store.saveResult(job.jobId, { errors });
        await store.update(job.jobId, {
          status: 'FAIL',
          processedRows: rows.length,
          errorCount: errors.length,
          message: `${errors.length} error(s) found; nothing was imported`,
        });
        logger.warn({ jobId: job.jobId, errors: errors.length }, 'upload FAILED validation');
        return;
      }

      // Valid: hand the rows to volume-service, which owns stocks.txt.
      try {
        const { data } = await volume.call(() =>
          requestJson(`${volumeServiceUrl}/stocks/import`, { method: 'POST', body: { rows: valid }, timeoutMs: importTimeoutMs }),
        );
        await store.saveResult(job.jobId, { imported: data });
        await store.update(job.jobId, {
          status: 'OK',
          processedRows: rows.length,
          message: `Imported ${valid.length} row(s): ${data.inserted} new, ${data.updated} updated`,
        });
        logger.info({ jobId: job.jobId, ...data }, 'upload OK');
      } catch (err) {
        await store.saveResult(job.jobId, { errors: [{ line: 0, message: `could not save to volume-service: ${err.message}` }] });
        await store.update(job.jobId, {
          status: 'FAIL',
          processedRows: rows.length,
          errorCount: 1,
          message: `File was valid but volume-service could not save it (${err.message}). Please upload again.`,
        });
        logger.error({ jobId: job.jobId, error: err.message }, 'upload FAILED: volume-service unavailable');
      }
    });
  }

  async function sendEmail(job) {
    await inJobTrace(job, 'email.send', async (span) => {
      const result = await store.readResult(job.jobId);
      let attempts = job.emailAttempts;
      try {
        await retry(
          () => {
            attempts++;
            return mailer.sendJobResult(job, result);
          },
          {
            retries: emailRetries,
            baseDelayMs: emailBaseDelayMs,
            shouldRetry: () => true,
            onRetry: (err, attempt, delay) => logger.warn({ jobId: job.jobId, attempt, delayMs: delay, error: err.message }, 'retrying email'),
          },
        );
        await store.update(job.jobId, { emailStatus: 'SENT', emailAttempts: attempts });
        logger.info({ jobId: job.jobId, to: job.email }, 'result email sent');
      } catch (err) {
        // A failed email never changes the job's result.
        span.setAttribute('email.failed', true);
        await store.update(job.jobId, { emailStatus: 'FAILED', emailAttempts: attempts });
        logger.error({ jobId: job.jobId, error: err.message }, 'result email FAILED');
      }
    });
  }

  /** Do one unit of work. Returns true if there was something to do. */
  async function tick() {
    const jobs = await store.list();
    const outbox = jobs.find((j) => (j.status === 'OK' || j.status === 'FAIL') && j.emailStatus === 'PENDING');
    if (outbox) {
      await sendEmail(outbox);
      return true;
    }
    const next = jobs.find((j) => j.status === 'PENDING');
    if (next) {
      await processJob(next);
      return true;
    }
    return false;
  }

  async function loop() {
    if (!running) return;
    try {
      busy = context.with(ROOT_CONTEXT, tick);
      const didWork = await busy;
      timer = setTimeout(loop, didWork ? 0 : pollMs);
    } catch (err) {
      logger.error({ err }, 'worker error');
      timer = setTimeout(loop, pollMs);
    } finally {
      busy = null;
    }
  }

  return {
    tick,
    /** Resume after a restart: a job that was mid-flight starts over (validation is all-or-nothing, so that's safe). */
    async recover() {
      for (const job of await store.list()) {
        if (job.status === 'PROCESSING') {
          await store.update(job.jobId, { status: 'PENDING', processedRows: 0, message: 'Restarted after service restart' });
          logger.warn({ jobId: job.jobId }, 'requeued job that was in progress at shutdown');
        }
      }
    },
    start() {
      running = true;
      timer = setTimeout(loop, 0);
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      if (busy) await busy.catch(() => {});
    },
  };
}

module.exports = { createWorker };

'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readTable, writeTable, createLock } = require('@stock-market/shared');

// jobs.txt is this service's "database". One row per upload job.
const COLUMNS = [
  'jobId', 'status', 'email', 'filename', 'createdAt', 'updatedAt',
  'totalRows', 'processedRows', 'errorCount', 'message',
  'emailStatus', 'emailAttempts', 'idempotencyKey', 'traceparent',
];
const NUMERIC = ['totalRows', 'processedRows', 'errorCount', 'emailAttempts'];

// Keep values safe for a pipe-delimited, one-line-per-row file.
const clean = (v) => String(v ?? '').replace(/[|\r\n]+/g, ' ').trim();

function createJobStore(dataDir) {
  const jobsFile = path.join(dataDir, 'jobs.txt');
  const uploadsDir = path.join(dataDir, 'uploads');
  const withLock = createLock();

  async function readAll() {
    try {
      const rows = await readTable(jobsFile);
      return rows.map((r) => {
        for (const k of NUMERIC) r[k] = Number(r[k] || 0);
        return r;
      });
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  const writeAll = (jobs) => writeTable(jobsFile, COLUMNS, jobs.map((j) => Object.fromEntries(COLUMNS.map((c) => [c, clean(j[c])]))));

  return {
    uploadPath: (jobId) => path.join(uploadsDir, `${jobId}.csv`),
    resultPath: (jobId) => path.join(uploadsDir, `${jobId}.result.json`),

    async init() {
      await fs.mkdir(uploadsDir, { recursive: true });
    },

    list: () => withLock(readAll),

    async get(jobId) {
      return (await withLock(readAll)).find((j) => j.jobId === jobId) || null;
    },

    /** Save the file and add a PENDING job. Same idempotency key => same job. */
    create({ content, email, filename, idempotencyKey, traceparent }) {
      return withLock(async () => {
        const jobs = await readAll();
        if (idempotencyKey) {
          const existing = jobs.find((j) => j.idempotencyKey === idempotencyKey);
          if (existing) return { job: existing, created: false };
        }
        const now = new Date().toISOString();
        const job = {
          jobId: randomUUID(),
          status: 'PENDING',
          email: clean(email),
          filename: clean(filename) || 'upload.csv',
          createdAt: now,
          updatedAt: now,
          totalRows: 0,
          processedRows: 0,
          errorCount: 0,
          message: 'Waiting to be processed',
          emailStatus: email ? 'PENDING' : 'SKIPPED',
          emailAttempts: 0,
          idempotencyKey: clean(idempotencyKey),
          traceparent: clean(traceparent),
        };
        // Write the file first, then the job row, so a job never points at a missing file.
        await fs.writeFile(this.uploadPath(job.jobId), content);
        jobs.push(job);
        await writeAll(jobs);
        return { job, created: true };
      });
    },

    /** Apply `changes` to a job and return the updated job. */
    update(jobId, changes) {
      return withLock(async () => {
        const jobs = await readAll();
        const job = jobs.find((j) => j.jobId === jobId);
        if (!job) throw new Error(`job ${jobId} not found`);
        Object.assign(job, changes, { updatedAt: new Date().toISOString() });
        await writeAll(jobs);
        return job;
      });
    },

    async saveResult(jobId, result) {
      await fs.writeFile(this.resultPath(jobId), JSON.stringify(result, null, 2));
    },

    async readResult(jobId) {
      try {
        return JSON.parse(await fs.readFile(this.resultPath(jobId), 'utf8'));
      } catch {
        return null;
      }
    },
  };
}

module.exports = { createJobStore };

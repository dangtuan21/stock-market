'use strict';
// Async upload: stock-facade -> volume-service -> file-service (202 + job id),
// background worker validates and imports via volume-service, then emails.
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs/promises');

process.env.LOG_LEVEL = 'silent';
const { sleep, readTable } = require('@stock-market/shared');
const fileSvc = require('../services/file-service/src/app');
const { readCsv, validateRow, parseCsvLine } = require('../services/file-service/src/csv');
const volume = require('../services/volume-service/src/app');
const facade = require('../services/stock-facade/src/app');

const listen = (app, port = 0) =>
  new Promise((resolve) => {
    const server = app.listen(port, () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
const stop = (server) => new Promise((r) => { server.close(r); server.closeAllConnections(); });
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });

function fakeMailer() {
  const sent = [];
  let failuresLeft = 0;
  return {
    sent,
    failNext(n) { failuresLeft = n; },
    async sendJobResult(job, result) {
      if (failuresLeft > 0) { failuresLeft--; throw new Error('SMTP down'); }
      sent.push({ to: job.email, jobId: job.jobId, status: job.status, errors: result?.errors?.length || 0 });
    },
  };
}

test('csv parsing and validation', () => {
  assert.deepStrictEqual(parseCsvLine('A,"Big, Co",Tech,10'), ['A', 'Big, Co', 'Tech', '10']);
  const { headerError, rows } = readCsv('symbol,name,sector,volume\nabc,ABC Inc,Tech,5\n\nX,,Tech,-1\n');
  assert.strictEqual(headerError, null);
  const seen = new Map();
  assert.deepStrictEqual(validateRow(rows[0], seen).row, { symbol: 'ABC', name: 'ABC Inc', sector: 'Tech', volume: 5 });
  const bad = validateRow(rows[1], seen).errors;
  assert.strictEqual(bad[0].line, 4);
  assert.ok(bad.some((e) => /name is required/.test(e.message)));
  assert.ok(bad.some((e) => /volume/.test(e.message)));
  assert.match(readCsv('ticker,price\n').headerError.message, /header must be/);
});

test('async upload end to end', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sm-up-'));
  const stocksFile = path.join(tmp, 'stocks.txt');
  await fs.copyFile(path.join(__dirname, '../services/volume-service/data/stocks.txt'), stocksFile);
  const mailer = fakeMailer();

  const filePort = await freePort();
  const v = await volume.createApp({
    stocksFile,
    cacheFile: '',
    fileServiceUrl: `http://127.0.0.1:${filePort}`,
    fileClientOptions: { baseDelayMs: 5, resetTimeoutMs: 200 },
  });
  const vs = await listen(v.app);
  const workerOptions = { pollMs: 20, emailBaseDelayMs: 5 };
  let f = await fileSvc.createApp({ dataDir: path.join(tmp, 'files'), volumeServiceUrl: vs.url, mailer, workerOptions });
  let fs1 = await listen(f.app, filePort);
  f.worker.start();
  const ui = facade.createApp({ volumeServiceUrl: vs.url });
  const us = await listen(ui.app);
  t.after(async () => {
    await f.worker.stop();
    for (const s of [fs1, vs, us]) await stop(s.server);
  });

  const upload = (csv, email = 'tuan@example.com', name = 't.csv') =>
    fetch(`${us.url}/api/uploads?email=${email}&filename=${name}`, { method: 'POST', body: csv, headers: { 'content-type': 'text/csv' } });
  const waitDone = async (jobId) => {
    for (let i = 0; i < 200; i++) {
      const job = await (await fetch(`${us.url}/api/uploads/${jobId}`)).json();
      if (job.status === 'OK' || job.status === 'FAIL') {
        if (job.emailStatus !== 'PENDING') return job;
      }
      await sleep(20);
    }
    throw new Error('job did not finish');
  };

  await t.test('valid file: 202 at once, then OK, imported, emailed once', async () => {
    const res = await upload('symbol,name,sector,volume\nAMD,Advanced Micro Devices,Technology,40000000\nAAPL,Apple Inc.,Technology,1\n');
    assert.strictEqual(res.status, 202);
    const { jobId, statusUrl } = await res.json();
    assert.strictEqual(statusUrl, `/api/uploads/${jobId}`);

    const job = await waitDone(jobId);
    assert.strictEqual(job.status, 'OK');
    assert.deepStrictEqual({ inserted: job.imported.inserted, updated: job.imported.updated }, { inserted: 1, updated: 1 });
    assert.strictEqual(job.emailStatus, 'SENT');
    assert.strictEqual(mailer.sent.filter((m) => m.jobId === jobId).length, 1);

    const rows = await readTable(stocksFile);
    assert.strictEqual(rows.find((r) => r.symbol === 'AMD').name, 'Advanced Micro Devices');
    assert.strictEqual(rows.find((r) => r.symbol === 'AAPL').volume, '1');
  });

  await t.test('invalid file: FAIL with line numbers, nothing imported', async () => {
    const before = await fs.readFile(stocksFile, 'utf8');
    const res = await upload('symbol,name,sector,volume\nZZZ,Zed,Tech,5\nbad symbol!,X,Tech,abc\nZZZ,Again,Tech,1\n');
    const job = await waitDone((await res.json()).jobId);
    assert.strictEqual(job.status, 'FAIL');
    assert.deepStrictEqual([...new Set(job.errors.map((e) => e.line))], [3, 4]);
    assert.strictEqual(await fs.readFile(stocksFile, 'utf8'), before, 'all or nothing');
    assert.strictEqual(mailer.sent.at(-1).status, 'FAIL');
  });

  await t.test('same idempotency key creates one job', async () => {
    const post = () =>
      fetch(`${vs.url}/uploads?filename=x.csv`, { method: 'POST', body: 'symbol,name,sector,volume\nQQQ,Q,ETF,1\n', headers: { 'idempotency-key': 'abc-123' } });
    const a = await (await post()).json();
    const b = await (await post()).json();
    assert.strictEqual(a.jobId, b.jobId);
    await waitDone(a.jobId);
  });

  await t.test('email failure is retried and never changes the result', async () => {
    mailer.failNext(2);
    const job = await waitDone((await (await upload('symbol,name,sector,volume\nRT,Retry Co,Tech,7\n')).json()).jobId);
    assert.strictEqual(job.status, 'OK');
    assert.strictEqual(job.emailStatus, 'SENT');
    assert.strictEqual(job.emailAttempts, 3);

    mailer.failNext(10);
    const job2 = await waitDone((await (await upload('symbol,name,sector,volume\nRT2,Retry Co,Tech,7\n')).json()).jobId);
    assert.strictEqual(job2.status, 'OK');
    assert.strictEqual(job2.emailStatus, 'FAILED');
    mailer.failNext(0);
  });

  await t.test('restart: in-progress job is picked up again, sent emails are not resent', async () => {
    await f.worker.stop();
    const res = await upload('symbol,name,sector,volume\nRST,Restart Co,Tech,9\n');
    const { jobId } = await res.json();
    await f.store.update(jobId, { status: 'PROCESSING', processedRows: 1 }); // as if we crashed mid-job
    const sentBefore = mailer.sent.length;

    await stop(fs1.server);
    f = await fileSvc.createApp({ dataDir: path.join(tmp, 'files'), volumeServiceUrl: vs.url, mailer, workerOptions });
    fs1 = await listen(f.app, filePort);
    f.worker.start();

    const job = await waitDone(jobId);
    assert.strictEqual(job.status, 'OK');
    assert.strictEqual(mailer.sent.length, sentBefore + 1, 'only the new job is emailed');
  });

  await t.test('file-service down: upload gets 503, breaker opens', async () => {
    await f.worker.stop();
    await stop(fs1.server);
    // Earlier successes are still in the breaker's 10 s window, so it takes
    // a number of failures before the failure rate passes 50%.
    let circuit;
    for (let i = 0; i < 40; i++) {
      const res = await upload('symbol,name,sector,volume\nDN,Down,Tech,1\n');
      assert.strictEqual(res.status, 503);
      circuit = await (await fetch(`${vs.url}/circuit`)).json();
      if (circuit.fileService === 'OPEN') break;
    }
    assert.strictEqual(circuit.fileService, 'OPEN');
    const res = await upload('symbol,name,sector,volume\nDN,Down,Tech,1\n');
    assert.match((await res.json()).upstream.error, /circuit open/);
    fs1 = await listen(f.app, filePort); // so t.after can close it
  });
});

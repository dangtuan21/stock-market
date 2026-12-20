'use strict';
// Runs price-service, volume-service and stock-facade in-process on random ports
// and checks the happy path plus the resiliency behaviour.
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');

process.env.LOG_LEVEL = 'silent';
const price = require('../services/price-service/src/app');
const volume = require('../services/volume-service/src/app');
const facade = require('../services/stock-facade/src/app');

const express = require('express');
const { sleep } = require('@stock-market/shared');

const listen = (app, port = 0) =>
  new Promise((resolve) => {
    const server = app.listen(port, () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });

const stop = (server) =>
  new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });

test('end to end: UI -> volume -> price, then failure handling', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sm-'));
  // The real price-service app, behind a test-only switch that can make it
  // slow or return errors. Stopping the server simulates it being down.
  const p = price.createApp();
  let mode = 'ok';
  const priceApp = express();
  priceApp.use(async (req, res, next) => {
    if (mode === 'error') return res.status(503).json({ error: 'unavailable' });
    if (mode === 'slow') await sleep(1000);
    next();
  });
  priceApp.use(p.app);
  let ps = await listen(priceApp);
  const pricePort = ps.server.address().port;
  const v = await volume.createApp({
    priceServiceUrl: ps.url,
    cacheFile: path.join(tmp, 'cache.txt'),
    priceClientOptions: { timeoutMs: 200, retries: 1, baseDelayMs: 5, resetTimeoutMs: 300, volumeThreshold: 2 },
  });
  const vs = await listen(v.app);
  const ui = facade.createApp({ volumeServiceUrl: vs.url });
  const us = await listen(ui.app);
  t.after(() => [ps, vs, us].forEach((s) => stop(s.server)));

  const get = async (q) => (await fetch(`${us.url}/api/stocks?symbols=${q}`)).json();

  await t.test('happy path merges volume and live price', async () => {
    const body = await get('AAPL,IBM,NOPE');
    assert.strictEqual(body.meta.priceSource, 'live');
    const aapl = body.stocks.find((s) => s.symbol === 'AAPL');
    assert.strictEqual(aapl.name, 'Apple Inc.');
    assert.ok(aapl.volume > 0);
    assert.ok(aapl.price > 200 && aapl.price < 260);
    assert.strictEqual(aapl.stale, false);
    // IBM has volume data but no price row: price is null, not an error.
    assert.strictEqual(body.stocks.find((s) => s.symbol === 'IBM').price, null);
    assert.deepStrictEqual(body.missing, ['NOPE']);
  });

  await t.test('price-service stopped: fallback to stale cache, breaker opens', async () => {
    await stop(ps.server);
    const first = await get('AAPL');
    assert.strictEqual(first.meta.priceSource, 'cache');
    assert.strictEqual(first.stocks[0].stale, true);
    assert.ok(first.stocks[0].price > 0);
    await get('AAPL');
    await get('AAPL');
    assert.strictEqual(v.prices.state(), 'OPEN');
    const circuit = await (await fetch(`${us.url}/api/circuit`)).json();
    assert.strictEqual(circuit.state, 'OPEN');
  });

  await t.test('price-service returning 5xx is retried, then falls back', async () => {
    ps = await listen(priceApp, pricePort);
    mode = 'error';
    await sleep(350); // let the breaker go half-open
    const body = await get('MSFT');
    assert.strictEqual(body.meta.priceSource, 'cache');
    assert.match(body.meta.priceError, /503/);
  });

  await t.test('slow price-service times out and falls back', async () => {
    mode = 'slow';
    await sleep(350);
    const started = Date.now();
    const body = await get('MSFT');
    assert.strictEqual(body.meta.priceSource, 'cache');
    assert.ok(Date.now() - started < 900, 'should not wait for the slow service');
  });

  await t.test('recovery closes the circuit', async () => {
    mode = 'ok';
    await sleep(350);
    const body = await get('MSFT');
    assert.strictEqual(body.meta.priceSource, 'live');
    assert.strictEqual(v.prices.state(), 'CLOSED');
  });
});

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

const listen = (app) =>
  new Promise((resolve) => {
    const server = app.listen(0, () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });

test('end to end: UI -> volume -> price, then failure handling', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sm-'));
  const p = price.createApp();
  const ps = await listen(p.app);
  const v = await volume.createApp({
    priceServiceUrl: ps.url,
    cacheFile: path.join(tmp, 'cache.txt'),
    priceClientOptions: { timeoutMs: 200, retries: 1, baseDelayMs: 5, resetTimeoutMs: 300, volumeThreshold: 2 },
  });
  const vs = await listen(v.app);
  const ui = facade.createApp({ volumeServiceUrl: vs.url, priceServiceUrl: ps.url });
  const us = await listen(ui.app);
  t.after(() => [ps, vs, us].forEach((s) => s.server.close()));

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

  await t.test('price-service down: fallback to stale cache, breaker opens', async () => {
    p.chaos.down = true;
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

  await t.test('slow price-service times out and falls back', async () => {
    p.chaos.down = false;
    p.chaos.delayMs = 1000;
    await new Promise((r) => setTimeout(r, 350)); // let the breaker go half-open
    const started = Date.now();
    const body = await get('MSFT');
    assert.strictEqual(body.meta.priceSource, 'cache');
    assert.ok(Date.now() - started < 900, 'should not wait for the slow service');
  });

  await t.test('recovery closes the circuit', async () => {
    p.chaos.delayMs = 0;
    await new Promise((r) => setTimeout(r, 350));
    const body = await get('MSFT');
    assert.strictEqual(body.meta.priceSource, 'live');
    assert.strictEqual(v.prices.state(), 'CLOSED');
  });
});

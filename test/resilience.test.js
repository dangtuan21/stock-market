'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { retry, isRetryable } = require('@stock-market/shared');

test('retry succeeds after transient failures', async () => {
  let calls = 0;
  const result = await retry(async () => {
    calls++;
    if (calls < 3) throw Object.assign(new Error('boom'), { status: 503 });
    return 'ok';
  }, { retries: 2, baseDelayMs: 1 });
  assert.strictEqual(result, 'ok');
  assert.strictEqual(calls, 3);
});

test('retry gives up after the retry budget', async () => {
  let calls = 0;
  await assert.rejects(retry(async () => { calls++; throw new Error('down'); }, { retries: 2, baseDelayMs: 1 }));
  assert.strictEqual(calls, 3);
});

test('4xx errors are not retried', async () => {
  let calls = 0;
  await assert.rejects(retry(async () => { calls++; throw Object.assign(new Error('bad'), { status: 400 }); }, { baseDelayMs: 1 }));
  assert.strictEqual(calls, 1);
  assert.strictEqual(isRetryable(Object.assign(new Error(), { name: 'TimeoutError' })), true);
});

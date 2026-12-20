'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { readTable, writeTable } = require('@stock-market/shared');

test('readTable parses header, skips comments and blank lines', async () => {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'sm-')), 't.txt');
  await fs.writeFile(file, '# comment\n\nsymbol|price\nAAPL|1.5\nMSFT | 2\n');
  assert.deepStrictEqual(await readTable(file), [
    { symbol: 'AAPL', price: '1.5' },
    { symbol: 'MSFT', price: '2' },
  ]);
});

test('writeTable round-trips', async () => {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'sm-')), 't.txt');
  await writeTable(file, ['a', 'b'], [{ a: 1, b: 'x' }]);
  assert.deepStrictEqual(await readTable(file), [{ a: '1', b: 'x' }]);
});

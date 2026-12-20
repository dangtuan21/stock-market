'use strict';
const fs = require('node:fs/promises');

/**
 * A tiny "database" on top of a pipe-delimited text file.
 * The first non-comment line is the header; lines starting with # are ignored.
 *
 *   symbol|name|sector|volume
 *   AAPL|Apple Inc.|Technology|51234000
 */
async function readTable(file) {
  const text = await fs.readFile(file, 'utf8');
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (lines.length === 0) return [];
  const header = lines[0].split('|').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split('|').map((c) => c.trim());
    return Object.fromEntries(header.map((h, i) => [h, cells[i] ?? '']));
  });
}

async function writeTable(file, header, rows) {
  const body = rows.map((r) => header.map((h) => String(r[h] ?? '')).join('|'));
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, [header.join('|'), ...body].join('\n') + '\n');
  await fs.rename(tmp, file); // atomic replace
}

module.exports = { readTable, writeTable };

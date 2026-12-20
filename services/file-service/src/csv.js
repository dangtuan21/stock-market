'use strict';

const HEADER = ['symbol', 'name', 'sector', 'volume'];
const SYMBOL_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;

/** Split one CSV line into fields. Supports "quoted, fields" and "" escapes. */
function parseCsvLine(line) {
  const fields = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      fields.push(field);
      field = '';
    } else {
      field += c;
    }
  }
  fields.push(field);
  return fields.map((f) => f.trim());
}

/**
 * Read the file into numbered lines. Returns the header problem (if any) and
 * the data lines, each with its line number in the original file.
 */
function readCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const headerIndex = lines.findIndex((l) => l.trim() !== '');
  if (headerIndex === -1) return { headerError: { line: 1, message: 'file is empty' }, rows: [] };

  const header = parseCsvLine(lines[headerIndex]).map((h) => h.toLowerCase());
  const headerError =
    header.join(',') === HEADER.join(',')
      ? null
      : { line: headerIndex + 1, message: `header must be "${HEADER.join(',')}", got "${header.join(',')}"` };

  const rows = [];
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    rows.push({ line: i + 1, fields: parseCsvLine(lines[i]) });
  }
  return { headerError, rows };
}

/**
 * Validate one data row. `seen` tracks symbols already in the file.
 * Returns { row } when valid, or { errors: [...] }.
 */
function validateRow({ line, fields }, seen) {
  const errors = [];
  const err = (message) => errors.push({ line, message });

  if (fields.length !== HEADER.length) {
    err(`expected ${HEADER.length} columns, found ${fields.length}`);
    return { errors };
  }
  const [rawSymbol, name, sector, volume] = fields;
  const symbol = rawSymbol.toUpperCase();

  if (!SYMBOL_RE.test(symbol)) err(`invalid symbol "${rawSymbol}" (1-10 letters, digits, "." or "-", starting with a letter)`);
  else if (seen.has(symbol)) err(`duplicate symbol ${symbol} (first seen on line ${seen.get(symbol)})`);
  else seen.set(symbol, line);

  if (!name) err('name is required');
  else if (name.length > 100) err('name is longer than 100 characters');
  if (!sector) err('sector is required');
  else if (sector.length > 50) err('sector is longer than 50 characters');
  if (!/^\d+$/.test(volume)) err(`volume must be a whole number >= 0, got "${volume}"`);
  if (fields.some((f) => f.includes('|'))) err('values must not contain "|"');

  return errors.length ? { errors } : { row: { symbol, name, sector, volume: Number(volume) } };
}

module.exports = { HEADER, parseCsvLine, readCsv, validateRow };

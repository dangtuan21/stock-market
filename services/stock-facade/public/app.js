'use strict';
// Vanilla JS UI. All server data is written with textContent (never innerHTML).

const $ = (id) => document.getElementById(id);
let jaegerUiUrl = 'http://localhost:16686';
let timer = null;

function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

function badge(text, kind) {
  return el('span', { class: `badge ${kind}` }, text);
}

async function loadStocks() {
  const symbols = $('symbols').value;
  const status = $('status');
  const started = performance.now();
  try {
    const res = await fetch(`/api/stocks?symbols=${encodeURIComponent(symbols)}`);
    const body = await res.json();
    const ms = Math.round(performance.now() - started);
    const traceId = res.headers.get('x-trace-id');
    status.replaceChildren();

    if (!res.ok) {
      status.append(badge(`error ${res.status}`, 'bad'), el('span', {}, body.error || 'request failed'));
    } else {
      const { meta } = body;
      status.append(
        el('span', {}, `${ms} ms`),
        el('span', {}, 'prices:'),
        meta.priceSource === 'live' ? badge('live', 'ok') : badge('cached (stale)', 'warn'),
        el('span', {}, 'circuit:'),
        badge(meta.circuit, meta.circuit === 'CLOSED' ? 'ok' : meta.circuit === 'OPEN' ? 'bad' : 'warn'),
      );
      if (meta.priceError) status.append(el('span', { class: 'muted' }, `(${meta.priceError})`));
      renderRows(body.stocks);
      $('missing').textContent = body.missing.length ? `Unknown symbols: ${body.missing.join(', ')}` : '';
    }
    if (traceId) {
      status.append(el('a', { href: `${jaegerUiUrl}/trace/${traceId}`, target: '_blank', rel: 'noopener' }, `trace ${traceId.slice(0, 8)}… ↗`));
    }
  } catch (err) {
    status.replaceChildren(badge('error', 'bad'), el('span', {}, err.message));
  }
  loadCircuit();
}

function renderRows(stocks) {
  const fmt = new Intl.NumberFormat();
  const rows = stocks.map((s) => {
    const tr = el('tr', s.stale ? { class: 'stale' } : {});
    const priceCell = el('td', { class: 'num' }, s.price == null ? '—' : `${s.price.toFixed(2)} ${s.currency}`);
    if (s.stale) priceCell.append(badge('stale', 'warn'));
    tr.append(
      el('td', {}, s.symbol),
      el('td', {}, s.name),
      el('td', {}, s.sector),
      el('td', { class: 'num' }, fmt.format(s.volume)),
      priceCell,
      el('td', { class: 'muted' }, s.priceAsOf ? new Date(s.priceAsOf).toLocaleTimeString() : '—'),
    );
    return tr;
  });
  $('rows').replaceChildren(...rows);
}

async function loadCircuit() {
  try {
    const circuit = await fetch('/api/circuit').then((r) => r.json());
    $('circuit').textContent = JSON.stringify(circuit, null, 2);
  } catch (err) {
    $('circuit').textContent = `could not load circuit status: ${err.message}`;
  }
}

$('search').addEventListener('submit', (e) => {
  e.preventDefault();
  loadStocks();
});

$('auto').addEventListener('change', (e) => {
  clearInterval(timer);
  timer = e.target.checked ? setInterval(loadStocks, 2000) : null;
});

// ---- Async upload: POST returns 202 + jobId, then poll the job until it is done ----

let pollTimer = null;

$('upload').addEventListener('submit', async (e) => {
  e.preventDefault();
  const file = $('file').files[0];
  if (!file) return;
  clearTimeout(pollTimer);
  $('uploadErrors').replaceChildren();
  $('uploadStatus').replaceChildren(el('span', {}, `Uploading ${file.name}…`));

  const qs = new URLSearchParams({ email: $('email').value.trim(), filename: file.name });
  try {
    const res = await fetch(`/api/uploads?${qs}`, { method: 'POST', headers: { 'content-type': 'text/csv' }, body: file });
    const body = await res.json();
    if (res.status !== 202) throw new Error(body.upstream?.error || body.error || `HTTP ${res.status}`);
    pollJob(body.jobId);
  } catch (err) {
    $('uploadStatus').replaceChildren(badge('upload failed', 'bad'), el('span', {}, err.message));
  }
});

async function pollJob(jobId) {
  try {
    const res = await fetch(`/api/uploads/${encodeURIComponent(jobId)}`);
    const job = await res.json();
    if (!res.ok) throw new Error(job.upstream?.error || job.error || `HTTP ${res.status}`);
    renderJob(job);
    if (job.status === 'PENDING' || job.status === 'PROCESSING') pollTimer = setTimeout(() => pollJob(jobId), 1000);
    else loadStocks();
  } catch (err) {
    // The job keeps running on the server; keep asking.
    $('uploadStatus').replaceChildren(badge('status unavailable', 'warn'), el('span', {}, `${err.message}, retrying…`));
    pollTimer = setTimeout(() => pollJob(jobId), 3000);
  }
}

function renderJob(job) {
  const kind = { OK: 'ok', FAIL: 'bad' }[job.status] || 'warn';
  const parts = [badge(job.status, kind), el('span', {}, job.filename), el('span', { class: 'muted' }, job.message)];
  if (job.status === 'PROCESSING' && job.totalRows) {
    const bar = el('progress', { max: job.totalRows, value: job.processedRows });
    parts.push(bar, el('span', { class: 'muted' }, `${job.processedRows}/${job.totalRows} rows`));
  }
  if (job.email) parts.push(el('span', { class: 'muted' }, `email: ${job.emailStatus.toLowerCase()}`));
  parts.push(el('span', { class: 'muted' }, `job ${job.jobId.slice(0, 8)}…`));
  $('uploadStatus').replaceChildren(...parts);
  $('uploadErrors').replaceChildren(...(job.errors || []).slice(0, 20).map((e) => el('li', {}, e.line ? `line ${e.line}: ${e.message}` : e.message)));
}

fetch('/api/config')
  .then((r) => r.json())
  .then((cfg) => {
    jaegerUiUrl = cfg.jaegerUiUrl;
    $('mailLink').href = cfg.mailUiUrl;
  })
  .finally(loadStocks);

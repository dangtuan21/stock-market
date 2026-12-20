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
    const [circuit, chaos] = await Promise.all([
      fetch('/api/circuit').then((r) => r.json()),
      fetch('/api/chaos').then((r) => r.json()),
    ]);
    $('circuit').textContent = `volume-service circuit: ${JSON.stringify(circuit, null, 2)}\nprice-service chaos:    ${JSON.stringify(chaos)}`;
  } catch (err) {
    $('circuit').textContent = `could not load status: ${err.message}`;
  }
}

async function setChaos(settings) {
  await fetch('/api/chaos', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) });
  syncChaosInputs(settings);
  loadCircuit();
}

function syncChaosInputs({ delayMs = 0, errorRate = 0, down = false }) {
  $('delayMs').value = delayMs;
  $('errorRate').value = errorRate;
  $('down').checked = down;
}

$('search').addEventListener('submit', (e) => {
  e.preventDefault();
  loadStocks();
});

$('auto').addEventListener('change', (e) => {
  clearInterval(timer);
  timer = e.target.checked ? setInterval(loadStocks, 2000) : null;
});

$('applyChaos').addEventListener('click', () =>
  setChaos({ delayMs: Number($('delayMs').value), errorRate: Number($('errorRate').value), down: $('down').checked }),
);

$('clearChaos').addEventListener('click', async () => {
  await fetch('/api/chaos', { method: 'DELETE' });
  syncChaosInputs({});
  loadCircuit();
});

document.querySelectorAll('[data-preset]').forEach((btn) =>
  btn.addEventListener('click', () => setChaos(JSON.parse(btn.dataset.preset))),
);

fetch('/api/config')
  .then((r) => r.json())
  .then((cfg) => { jaegerUiUrl = cfg.jaegerUiUrl; })
  .finally(loadStocks);

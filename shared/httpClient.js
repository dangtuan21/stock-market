'use strict';

class HttpError extends Error {
  constructor(status, url, body) {
    super(`HTTP ${status} from ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

/**
 * GET/POST JSON with a hard timeout. Uses global fetch; OpenTelemetry's undici
 * instrumentation injects the W3C `traceparent` header automatically, which is
 * what links the spans of different services into one trace.
 */
async function requestJson(url, { method = 'GET', body, timeoutMs = 800, headers = {} } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err.name === 'TimeoutError') {
      const e = new Error(`Timed out after ${timeoutMs}ms calling ${url}`);
      e.name = 'TimeoutError';
      throw e;
    }
    throw err;
  }
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) throw new HttpError(res.status, url, data);
  return { data, headers: res.headers, status: res.status };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

module.exports = { requestJson, HttpError };

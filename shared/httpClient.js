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
 * GET/POST with a hard timeout, returning parsed JSON. Uses global fetch; OpenTelemetry's undici
 * instrumentation injects the W3C `traceparent` header automatically, which is
 * what links the spans of different services into one trace.
 */
async function requestJson(url, { method = 'GET', body, timeoutMs = 800, headers = {} } = {}) {
  // A string body is sent as-is (e.g. an uploaded CSV file); anything else as JSON.
  const raw = typeof body === 'string';
  const contentType = body === undefined ? {} : { 'content-type': raw ? 'text/csv' : 'application/json' };
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { accept: 'application/json', ...contentType, ...headers },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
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

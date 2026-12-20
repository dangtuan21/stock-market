# stock-market

A small Node.js microservices demo built to show three things clearly:

1. **Service-to-service communication**: synchronous REST calls between services
2. **Transaction tracing**: one trace across all services in Jaeger, plus trace ids in every log line
3. **Resiliency**: timeout, retry with backoff, circuit breaker, stale-cache fallback, and a chaos switch to break things on purpose

```
 browser ──► stock-view :3000 ──► volume-service :3001 ──► price-service :3002
                 (UI + BFF)        stocks.txt (info, volume)     prices.txt (price)
                                   price-cache.txt (fallback)

 all three ──OTLP/HTTP──► Jaeger :4318   (UI on :16686)
```

| Service | Port | What it does | "Database" |
|---|---|---|---|
| **stock-view** | 3000 | Serves the web page. Its `/api/*` routes call volume-service (and price-service's chaos switch for the demo). | none |
| **volume-service** | 3001 | `GET /stocks?symbols=AAPL,MSFT`: reads company info and volume, makes **one batched call** to price-service, merges and returns. | `data/stocks.txt`, `price-cache.txt` |
| **price-service** | 3002 | `GET /prices?symbols=...`: returns prices with a ±1% jitter so they move. `POST /chaos` injects latency/errors. | `data/prices.txt` |

Each service owns its own text file. Files are pipe-delimited with a header row; `#` lines are comments. Edit them freely: they are re-read on every request.

## Run it

### With Docker (recommended: includes Jaeger)

```bash
docker compose up --build
```

- App: http://localhost:3000
- Jaeger: http://localhost:16686

### Without Docker

Requires Node 20+.

```bash
npm install
docker compose up -d jaeger   # optional, for traces
npm run dev                   # starts all three services with prefixed logs
```

No Jaeger? Run `OTEL_SDK_DISABLED=true npm run dev` to turn tracing off.

### Tests

```bash
npm test
```

Unit tests for the retry logic and the text-file DB, plus an end-to-end test that starts all three services in-process and checks the happy path, fallback, the breaker opening on failures and on timeouts, and recovery.

## Demo script

Open http://localhost:3000 and Jaeger side by side. Tick **auto-refresh every 2s** so requests keep flowing.

**1. Happy path.** The table shows volume (from volume-service) and live prices (from price-service). The status line shows `prices: live` and `circuit: CLOSED`. Click the **trace ↗** link: Jaeger shows one trace with three services:

```
stock-view      GET /api/stocks
└─ stock-view     GET  (client call)
   └─ volume-service GET /stocks
      └─ volume-service GET  (client call)
         └─ price-service  GET /prices
```

`IBM` has volume but no price row, so its price shows `—`. `XYZ` is unknown and listed under "Unknown symbols".

**2. Flaky price-service.** Click **Flaky (50%)**. Most requests still show live prices, because volume-service retries failed calls (exponential backoff with jitter). In Jaeger you'll see several `price-service GET /prices` spans in one trace, with `chaos.error` and `price.retry` events. Logs show `retrying price-service`.

**3. Slow price-service.** Click **Slow (1.5s)**. Each attempt is cut off after 800 ms. After the retries run out, volume-service serves **cached prices**: rows turn yellow and are marked `stale`. After a few failures the circuit **opens** (`circuit: OPEN`) and responses become instant, because volume-service no longer waits on price-service at all. In Jaeger, traces taken while the circuit is open contain **no** price-service spans.

**4. price-service down.** Click **Down** (or `docker compose stop price-service`). Same as above: stale data, circuit open, UI still works.

**5. Recovery.** Click **Heal** (or `docker compose start price-service`). Within about 10 s the breaker goes `HALF_OPEN`, sends one trial request, and on success goes back to `CLOSED`. Prices are live again.

You can drive the chaos switch from the command line too:

```bash
curl -X POST localhost:3002/chaos -H 'content-type: application/json' -d '{"delayMs":1500}'
curl -X POST localhost:3002/chaos -H 'content-type: application/json' -d '{"errorRate":0.5}'
curl -X POST localhost:3002/chaos -H 'content-type: application/json' -d '{"down":true}'
curl -X DELETE localhost:3002/chaos          # heal
curl localhost:3001/circuit                  # breaker state and counters
```

**Following a request through the logs.** Every log line is JSON with `trace_id`. Copy one from the UI's trace link (or the `x-trace-id` response header) and run:

```bash
docker compose logs | grep <trace_id>
```

You'll see the same request logged by all three services.

## How it works

### Service-to-service communication
- Plain HTTP/JSON with `fetch`, wrapped in `shared/httpClient.js` (adds a hard timeout and turns non-2xx into errors).
- volume-service sends **one batched request** for all symbols instead of one per symbol.
- Service URLs come from environment variables (`PRICE_SERVICE_URL`, `VOLUME_SERVICE_URL`), so the same code runs locally and in Compose.

### Transaction tracing
- `shared/tracing.js` starts the OpenTelemetry Node SDK with HTTP-server and fetch (undici) instrumentation, exporting to Jaeger over OTLP/HTTP. It is loaded first in each service's `src/index.js`.
- The W3C `traceparent` header is added to outgoing calls and read from incoming ones automatically. That header is what links spans from different services into one trace.
- volume-service and price-service add span **events** (`price.attempt`, `price.retry`, `price.fallback`, `chaos.delay`, `chaos.error`) and attributes (`stock.price.source`, `stock.circuit.state`) so resiliency behaviour is visible inside the trace.
- `shared/logger.js` (pino) adds `trace_id` and `span_id` to every log line. Responses carry an `x-trace-id` header, and the UI links straight to the trace in Jaeger.

### Resiliency (volume-service → price-service)
Implemented in `services/volume-service/src/priceClient.js`, in layers:

| Layer | What | Default | Env var |
|---|---|---|---|
| Timeout | Abort each HTTP attempt | 800 ms | `PRICE_TIMEOUT_MS` |
| Retry | Extra attempts on timeout, network error, 5xx/429 (not other 4xx). Exponential backoff with full jitter. | 2 retries | `PRICE_RETRIES` |
| Circuit breaker | [opossum](https://nodeshift.dev/opossum/). Opens when ≥50% of calls fail (min. 3 calls in a 10 s window); fails fast while open; half-opens after the reset timeout. | 10 s reset | `BREAKER_RESET_MS` |
| Fallback | Serve last known prices from cache (in memory and `price-cache.txt`), flagged `stale: true`. Symbols never seen before get `price: null`. | | `PRICE_CACHE_FILE` |
| Health checks | `/health` on every service; Compose starts services in order once dependencies are healthy. | | |

Bad input never takes the system down: unknown symbols are reported in `missing`, and a 4xx from price-service is not counted against its health.

## Project layout

```
shared/                    code used by all services (npm workspace)
  tracing.js               OpenTelemetry setup
  logger.js                pino logger with trace ids
  httpClient.js            fetch + timeout + HttpError
  resilience.js            retry with exponential backoff + jitter
  textDb.js                pipe-delimited text file read/write
  middleware.js            request logging, x-trace-id header, span naming
services/
  price-service/           src/app.js, data/prices.txt
  volume-service/          src/app.js, src/priceClient.js, data/stocks.txt
  stock-view/              src/app.js, public/ (vanilla HTML/CSS/JS)
test/                      node:test unit + end-to-end tests
scripts/dev.js             run all services locally
Dockerfile                 one image recipe, pick the service with --build-arg SERVICE=...
docker-compose.yml         three services + Jaeger
```

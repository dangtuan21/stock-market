# stock-market

A small Node.js microservices demo built to show three things clearly:

1. **Service-to-service communication**: synchronous REST calls between services, plus an **asynchronous** file upload (202 Accepted, background job, email when done)
2. **Transaction tracing**: one trace across all services in Jaeger, plus trace ids in every log line
3. **Resiliency**: timeout, retry with backoff, circuit breaker, and stale-cache fallback, demonstrated by stopping or pausing price-service

```
 browser ──► stock-facade :3000 ──► volume-service :3001 ──► price-service :3002
                 (UI + BFF)        stocks.txt (info, volume)     prices.txt (price)
                                   price-cache.txt (fallback)
                                          │  ▲
                              upload      ▼  │ import valid rows
                                     file-service :3003 ──SMTP──► Mailpit :1025 (inbox UI on :8025)
                                     jobs.txt, uploads/

 all services ──OTLP/HTTP──► Jaeger :4318   (UI on :16686)
```

| Service | Port | What it does | "Database" |
|---|---|---|---|
| **stock-facade** | 3000 | Serves the web page. Its `/api/*` routes call volume-service. | none |
| **volume-service** | 3001 | `GET /stocks?symbols=AAPL,MSFT`: reads company info and volume, makes **one batched call** to price-service, merges and returns. | `data/stocks.txt`, `price-cache.txt` |
| **price-service** | 3002 | `GET /prices?symbols=...`: returns prices with a ±1% jitter so they move. | `data/prices.txt` |
| **file-service** | 3003 | Accepts ticker CSV uploads as background jobs, validates them, sends valid rows to volume-service, emails the result. | `data/jobs.txt`, `data/uploads/` |

Each service owns its own text file. Files are pipe-delimited with a header row; `#` lines are comments. Edit them freely: they are re-read on every request.

## Run it

### With Docker (recommended: includes Jaeger)

```bash
docker compose up --build
```

- App: http://localhost:3000
- Jaeger: http://localhost:16686
- Mail inbox (Mailpit): http://localhost:8025

### Without Docker

Requires Node 20+.

```bash
npm install
docker compose up -d jaeger mailpit
npm run dev
```

`docker compose up -d jaeger mailpit` is optional and gives you traces and the mail inbox. `npm run dev` starts all four services with prefixed logs.

No Jaeger? Run `OTEL_SDK_DISABLED=true npm run dev` to turn tracing off.

### Tests

```bash
npm test
```

Unit tests for the retry logic, the text-file DB and CSV validation, plus end-to-end tests that start the services in-process. They cover the price path (happy path, fallback, the breaker opening on failures and on timeouts, recovery) and the upload path (OK, FAIL with line numbers, idempotent retries, email retries, restart recovery, file-service down).

## Try it with curl

Once the services are running (`docker compose up --build` or `npm run dev`), you can hit them directly:

Full data through volume-service (it calls price-service):

```bash
curl "localhost:3001/stocks?symbols=AAPL,MSFT,GOOGL"
```

Prices only:

```bash
curl "localhost:3002/prices?symbols=AAPL,MSFT"
```

Take price-service down, or freeze it so calls hang, and bring it back:

```bash
docker compose stop price-service
docker compose start price-service
docker compose pause price-service
docker compose unpause price-service
```

Circuit breaker state and health:

```bash
curl localhost:3001/circuit
curl localhost:3001/health
```

Try stopping price-service and calling `/stocks` a few times. You'll see prices marked `stale: true`, and `/circuit` will show the breaker `OPEN`. Start it again, wait about 10 seconds, and the breaker closes again.

## Demo script

Open http://localhost:3000 and Jaeger side by side. Tick **auto-refresh every 2s** so requests keep flowing.

**1. Happy path.** The table shows volume (from volume-service) and live prices (from price-service). The status line shows `prices: live` and `circuit: CLOSED`. Click the **trace ↗** link: Jaeger shows one trace with three services:

```
stock-facade      GET /api/stocks
└─ stock-facade   GET  (client call)
   └─ volume-service GET /stocks
      └─ volume-service GET  (client call)
         └─ price-service  GET /prices
```

`IBM` has volume but no price row, so its price shows `—`. `XYZ` is unknown and listed under "Unknown symbols".

**2. price-service down.** Run `docker compose stop price-service`. Calls to it now fail. volume-service retries them (exponential backoff with jitter), then serves **cached prices**: rows turn yellow and are marked `stale`. Logs show `retrying price-service` and `serving cached prices (fallback)`. After a few failures the circuit **opens** (`circuit: OPEN`): volume-service stops calling price-service at all and answers straight from the cache. In Jaeger, traces taken while the circuit is open contain **no** price-service spans.

**3. Recovery.** Run `docker compose start price-service`. Within about 10 s the breaker goes `HALF_OPEN`, sends one trial request, and on success goes back to `CLOSED`. Prices are live again.

**4. Slow price-service.** Run `docker compose pause price-service`. The container is frozen, so connections hang instead of failing. Each attempt is cut off after 800 ms, so a request takes about 2.5 s (3 attempts plus backoff) before falling back to the cache. In Jaeger you'll see three CLIENT spans that each stop at 800 ms, with `price.retry` events. Once the circuit opens, responses are instant again. Run `docker compose unpause price-service` to recover.

The same commands are listed under [Try it with curl](#try-it-with-curl).

**Following a request through the logs.** Every log line is JSON with `trace_id`. Copy one from the UI's trace link (or the `x-trace-id` response header) and run:

```bash
T=PASTE_TRACE_ID_HERE
docker compose logs | grep "$T"
```

You'll see the same request logged by all three services.

## How it works

### Service-to-service communication: synchronous REST

**The flow**

```
Browser → stock-facade :3000  /api/stocks
        → volume-service :3001  GET /stocks?symbols=AAPL,MSFT
            1. reads stocks.txt (name, sector, volume)
            2. → price-service :3002  GET /prices?symbols=AAPL,MSFT
            3. merges price into each stock
        ← one JSON response back up the chain
```

"Synchronous" means volume-service waits for price-service to reply before it answers. The caller is blocked for the whole chain.

**In the code**

- `shared/httpClient.js` has `requestJson(url, { timeoutMs })`. It's a thin wrapper around Node's built-in `fetch` that adds three things:
  - a hard timeout using `AbortSignal.timeout`, 800 ms by default
  - an `HttpError` for any non-2xx response, so callers can tell a 4xx from a 5xx
  - JSON parsing
- `services/volume-service/src/priceClient.js` builds the URL and calls `requestJson` for the whole list at once. That's one batched call, not one call per stock, which avoids the "N+1 calls" problem.
- `services/volume-service/src/app.js` (`/stocks`) merges the results by symbol and reports any unknown symbols under `missing`.
- **Service addresses** come from environment variables, for example `PRICE_SERVICE_URL=http://price-service:3002`. In Compose, Docker DNS resolves the service name, which is basic service discovery.
- **Tracing hooks in automatically.** OpenTelemetry adds a `traceparent` header to every outgoing `fetch`. That header is what links the three services into one trace (see [Transaction tracing](#transaction-tracing)).

**Trade-offs of synchronous REST**

- ✅ Simple, easy to debug with curl, and you get the answer right away.
- ❌ Temporal coupling: if price-service is slow or down, volume-service suffers too. That's exactly why the timeouts, retries and circuit breaker exist (see [Resiliency](#resiliency-volume-service--price-service)).
- ❌ Latency adds up along the chain.

**The production alternatives**

- **gRPC** gives typed contracts and is faster.
- **Async messaging** with Kafka or RabbitMQ: price-service would publish price updates, and volume-service would keep its own copy, so a read never depends on price-service being up.

### Service-to-service communication: asynchronous upload

Some work takes too long for a request to wait on: importing a big ticker file might take 10 minutes. So the upload is **asynchronous**: the request only hands the file over and gets a receipt (a job id) back at once. The work happens later, in the background, and the user is told the result by email.

**The flow**

```
Browser → stock-facade   POST /api/uploads?email=...&filename=...   (body: CSV)
        → volume-service POST /uploads
        → file-service   POST /jobs
              1. saves the file to data/uploads/<jobId>.csv
              2. adds a PENDING row to jobs.txt
        ← 202 Accepted { jobId }   (back up the chain in milliseconds)

        ... later, inside file-service, the background worker ...
              3. picks the job from jobs.txt, sets PROCESSING, updates progress
              4. validates every row (all or nothing)
              5. valid   → POST volume-service /stocks/import → stocks.txt → OK
                 invalid → errors with line numbers saved, nothing imported → FAIL
              6. emails the result (OK or FAIL + errors) via SMTP

Browser polls  GET /api/uploads/<jobId>  → volume-service → file-service
        ← { status: PENDING | PROCESSING | OK | FAIL, processedRows, totalRows, errors }
```

**No message broker.** `jobs.txt` *is* the queue. The worker polls it every second, and because it's on disk, nothing is lost on restart: a job that was `PROCESSING` when file-service stopped is set back to `PENDING` and runs again from the start (safe, because validation is all or nothing and nothing is written until the end). Real systems would use RabbitMQ, SQS or Kafka for this; the pattern (accept, queue, process, notify) is the same.

**The file format** (CSV, header required, see `samples/`):

```
symbol,name,sector,volume
AMD,Advanced Micro Devices Inc.,Technology,41250000
"BRK.B","Berkshire Hathaway Inc., Class B",Financials,3540000
```

Rules: symbol 1-10 letters, digits, `.` or `-` (starting with a letter, no duplicates in the file); name and sector required; volume a whole number ≥ 0; no `|` anywhere. Existing symbols are updated, new ones added. One bad row fails the whole file, and every error is reported with its line number.

**In the code**

- `services/file-service/src/app.js`: `POST /jobs` saves the file and the job, answers `202` with a `Location` header. `GET /jobs/:jobId` returns status, progress and errors.
- `services/file-service/src/worker.js`: the background worker. Each loop it first sends any pending result email, then processes the oldest `PENDING` job.
- `services/file-service/src/csv.js`: CSV parsing (quoted fields supported) and row validation.
- `services/file-service/src/jobStore.js`: `jobs.txt` read/write behind a lock, since text files have no transactions.
- `services/file-service/src/mailer.js`: the email, sent with nodemailer.
- volume-service still **owns** `stocks.txt`: file-service never writes it directly, it calls `POST /stocks/import`.

**Resiliency on the new calls**

- volume-service → file-service and file-service → volume-service both use the same timeout, retry with backoff, and circuit breaker as the price calls (`shared/breaker.js`). If file-service is down, an upload gets a clear `503` instead of hanging.
- **Retries can't create duplicate jobs.** volume-service sends an `Idempotency-Key` header and reuses it on every retry; file-service returns the existing job if it has seen that key.
- **Email is sent once per job.** The job's `emailStatus` (`PENDING`, `SENT`, `FAILED`, `SKIPPED`) works as an outbox: after a restart, only jobs still `PENDING` are emailed. Each email also has a fixed `Message-ID` of `<jobId@stock-market.local>`, so a duplicate could be dropped by the mail system.
- **Email failures never change the result.** Sending is retried 3 times with backoff; if it still fails, `emailStatus` becomes `FAILED` but the job stays `OK` or `FAIL`, and the user can still see it by polling.

**Tracing** follows the job into the background: file-service stores the upload request's `traceparent` with the job, and the worker continues that trace. In Jaeger, one trace shows the upload request (about 100 ms), then `upload.process` (the background work), the `POST /stocks/import` call to volume-service, and `email.send`, even though they happen seconds or minutes after the 202 was returned.

**Try it**

In the UI, use **Upload tickers**: pick `samples/tickers-ok.csv` or `samples/tickers-bad.csv`, enter any email address and watch the status go `PENDING` → `PROCESSING` (with a progress bar) → `OK` or `FAIL`. Then open the inbox at http://localhost:8025. Mailpit catches every email; nothing is really sent.

From the command line:

```bash
curl -i -X POST "localhost:3001/uploads?email=me@example.com&filename=tickers-ok.csv" --data-binary @samples/tickers-ok.csv
```

Copy the `jobId` from the response and poll it:

```bash
J=PASTE_JOB_ID_HERE
curl "localhost:3001/uploads/$J"
```

To see recovery, restart file-service while a job is `PROCESSING` (`docker compose restart file-service`). The job starts over and finishes, and you still get exactly one email.

Processing is slowed down on purpose (`PROCESS_ROW_DELAY_MS: 300` in `docker-compose.yml`, so the 30-row sample takes about 9 seconds). Set it to `0` for full speed.

### Transaction tracing

**Trace vs span**

- A **trace** is one user request end to end. It has one **trace ID**, shared by every service the request touches.
- A **span** is one timed **operation** inside that trace, with its own **span ID** and a parent span. A span belongs to an operation, not to a service, so one service can create several spans:
  - a **SERVER** span for each request it receives (this is the `span_id` you see in the logs)
  - a **CLIENT** span for each call it makes to another service
  - one more CLIENT span for **each retry**
- So a normal request through this app has about 5 spans:

```
stock-facade    SERVER  GET /api/stocks
└ stock-facade  CLIENT  GET → volume-service
  └ volume-service SERVER  GET /stocks
    └ volume-service CLIENT  GET → price-service    (one per attempt when retrying)
      └ price-service SERVER  GET /prices
```

**How the trace ID crosses services: W3C `traceparent`**

Every outgoing call carries a header like `traceparent: 00-<trace id>-<parent span id>-01`. The receiving service reads it and continues the same trace instead of starting a new one. That header is the whole trick behind distributed tracing.

**How it's wired**

- `shared/tracing.js` loads **first** in every service, before Express, and starts the OpenTelemetry `NodeSDK` with:
  - `HttpInstrumentation`: a SERVER span per incoming request, and reads `traceparent`. It skips `/health` and static files.
  - `UndiciInstrumentation`: a CLIENT span per outgoing `fetch`, and injects `traceparent`.
  - `OTLPTraceExporter`: sends spans to Jaeger on port 4318.
  - The business logic has no tracing code in it. That is what auto-instrumentation means.
- Custom data on spans makes behaviour searchable in Jaeger:
  - attributes `stock.price.source` (`live` or `cache`) and `stock.circuit.state` on volume-service's span
  - events `price.attempt`, `price.retry` and `price.fallback`
- `shared/logger.js` uses a pino `mixin()` to add `trace_id` and `span_id` from the active span to **every log line** in every service, for example `{"service":"volume-service","trace_id":"4bf92f…","msg":"circuit OPEN"}`.
- `shared/middleware.js` returns the trace ID in an **`x-trace-id`** response header. The UI uses it to link each request to Jaeger.

**Try it**

Make a request and note the `x-trace-id` header:

```bash
curl -i "localhost:3001/stocks?symbols=AAPL"
```

Put that ID in a variable, then find the request in the logs of every service:

```bash
T=PASTE_TRACE_ID_HERE
docker compose logs | grep "$T"
```

Then open `http://localhost:16686/trace/<trace-id>` in Jaeger to see the full span tree, including CLIENT spans and retries, which the logs don't show.

**Observation table from the logs**

With `T` still set, this builds a per-service table for that trace from the `request` log lines (needs `jq`):

```bash
docker compose logs --no-log-prefix | grep "$T" | grep '"msg":"request"' \
  | jq -r '[.service, .trace_id, .span_id, .method+" "+.path, (.time-.ms), .time, .ms, .status] | @tsv' \
  | sort -t$'\t' -k5n \
  | column -t -s$'\t' -N SERVICE,TRACE,SPAN,REQUEST,START,END,MS,STATUS
```

A real example (first request after restarting the containers):

| Service | Span ID | Parent | Request | Start | End | Duration | Status |
|---|---|---|---|---|---|---|---|
| stock-facade | 38ccdf04f40921b7 | (root) | GET /api/stocks?symbols=AAPL | …803 | …880 | 77 ms | 200 |
| volume-service | 8cc9bda155d7fe5a | stock-facade | GET /stocks?symbols=AAPL | …839 | …874 | 35 ms | 200 |
| price-service | 08e605af8d9a3e1d | volume-service | GET /prices?symbols=AAPL | …865 | …867 | 2 ms | 200 |

All rows share trace ID `3dea1fad331d8383215e653e2200b2ac`. Start is end time minus duration. The logs don't record the parent span; Jaeger does.

**Reading the timings**

- price-service did only **2 ms** of work, so it isn't the bottleneck.
- volume-service took **35 ms**, but only 2 ms of that was waiting on price-service. The rest was its own work before the call: reading `stocks.txt` and opening a new connection.
- stock-facade took **77 ms**, and about 36 ms passed before volume-service even received the request: TCP connection setup and first-call warm-up.
- That's a **cold start**: freshly started containers, no keep-alive connections yet, code paths not yet compiled. Repeat the request and totals drop to a few milliseconds. In Jaeger these gaps show up as empty space between the bars.

**In production** you'd also add a sampling rate (instead of tracing 100% of requests), an OpenTelemetry Collector between the services and the backend, and ship logs to Loki or ELK so Grafana can jump from a log line to its trace.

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

**How the layers work together**

Here is what happens to one request for `/stocks?symbols=AAPL` in each situation. All of this logic sits in volume-service, around its call to price-service.

1. **Healthy.** volume-service calls price-service and gets a price in a few milliseconds. It saves the price to its cache, and the response has `stale: false` and `priceSource: "live"`. The breaker stays **CLOSED**.
2. **price-service is slow or hung** (`docker compose pause price-service`).
   - Attempt 1 gets no response, and the **timeout** aborts it at 800 ms.
   - **Retry:** it waits a random 0–100 ms and tries again, which times out too. It waits 0–200 ms and tries a third time, which also times out.
   - All 3 attempts failed, so the **fallback** returns the cached AAPL price with `stale: true` and `priceSource: "cache"`. The user still gets data, about 2.5 s later.
   - The **breaker** counts the whole call as one failure.
3. **Failures pile up.** Once at least 3 calls have been made in the last 10 s and 50% or more of them failed, the breaker trips to **OPEN**. From then on volume-service **doesn't call price-service at all** and answers straight from the cache in about 5 ms. That protects both sides: users aren't stuck waiting 2.5 s, and a struggling price-service isn't flooded with requests.
4. **Recovery** (`docker compose unpause price-service`). After 10 s the breaker goes **HALF_OPEN** and lets one trial call through.
   - If the trial succeeds, the breaker goes back to **CLOSED**, live prices return and the cache is refreshed.
   - If it fails, the breaker goes back to **OPEN** and waits another 10 s.

When price-service is **stopped** instead of paused (`docker compose stop price-service`), each call fails right away instead of hanging, so there is no 800 ms wait. Retries finish quickly, the fallback kicks in, and the breaker opens after a couple of requests.

**In one line:** the timeout stops waiting, retries absorb brief glitches, the breaker stops calling a service that's clearly down, and the fallback keeps users served in the meantime.

**Watch it happen**

Follow volume-service's logs in one terminal:

```bash
docker compose logs -f volume-service
```

In a second terminal, pause price-service and call `/stocks` a few times:

```bash
docker compose pause price-service
curl "localhost:3001/stocks?symbols=AAPL"
curl "localhost:3001/stocks?symbols=AAPL"
curl "localhost:3001/stocks?symbols=AAPL"
curl localhost:3001/circuit
```

The logs show `retrying price-service`, then `serving cached prices (fallback)`, then `circuit OPEN`. Now bring it back, wait about 10 seconds, and call it again:

```bash
docker compose unpause price-service
curl "localhost:3001/stocks?symbols=AAPL"
```

The logs show `circuit HALF_OPEN` and then `circuit CLOSED`.

## Project layout

```
shared/                    code used by all services (npm workspace)
  tracing.js               OpenTelemetry setup
  logger.js                pino logger with trace ids
  httpClient.js            fetch + timeout + HttpError
  resilience.js            retry with exponential backoff + jitter
  textDb.js                pipe-delimited text file read/write
  middleware.js            request logging, x-trace-id header, span naming
  breaker.js               retry + circuit breaker wrapper for any call
  lock.js                  in-process lock for read-modify-write of text files
services/
  price-service/           src/app.js, data/prices.txt
  volume-service/          src/app.js, src/priceClient.js, data/stocks.txt
  stock-facade/            src/app.js, public/ (vanilla HTML/CSS/JS)
  file-service/            src/app.js, src/worker.js, src/csv.js, src/jobStore.js, src/mailer.js
samples/                   tickers-ok.csv and tickers-bad.csv to try the upload
test/                      node:test unit + end-to-end tests
scripts/dev.js             run all services locally
Dockerfile                 one image recipe, pick the service with --build-arg SERVICE=...
docker-compose.yml         four services + Jaeger + Mailpit
```

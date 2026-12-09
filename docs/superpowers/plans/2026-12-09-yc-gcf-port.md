# Port gk-oura-mcp to Yandex Cloud Functions and Google Cloud Functions gen2

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the same Oura MCP server on Yandex Cloud Functions (behind Yandex API Gateway) and Google Cloud Functions gen2, keeping the existing Cloudflare Workers deployment working unchanged.

**Architecture:** Extract the platform-independent part of `src/index.js` (routing, login/callback, JSON-RPC dispatch) into `src/core.js` with a `store` parameter replacing the Durable Object binding. Replace OAuth-token storage everywhere with one shared `createKvTokenStore(kv, env, opts)` that persists a single JSON state object through a tiny KV contract (`read()`/`write(value, etag)`) with optimistic concurrency. Add per-platform entry points `src/yc.js` (event→Request, Response→proxy JSON) and `src/gcp.js` ((req,res)→Request, Response→res) plus KV backends for Yandex Object Storage (IAM Bearer token from `context.token`) and Google Cloud Storage (metadata-server token, JSON API).

**Tech Stack:** Node.js 22 runtimes (YC `nodejs22`, GCF gen2 `nodejs22`), ESM (`"type": "module"`), Web standard `fetch`/`Request`/`Response`, zero runtime npm dependencies, `node:test` for tests, `yc` / `gcloud` CLIs + PowerShell for deploy.

**Spec:** `docs/superpowers/specs/2026-12-09-yc-gcf-port-design.md`

## Global Constraints

- Zero runtime npm dependencies; only Node stdlib and Web APIs. `wrangler` stays a devDependency.
- Runtime targets: Yandex `nodejs22` (22.15), Google Cloud Functions gen2 `nodejs22`.
- `src/tools.js` and `src/analysis.js` are NOT modified.
- Existing URL scheme on every platform: `POST /<MCP_SECRET>/mcp`, `GET /<MCP_SECRET>/login`, `GET /callback`, `GET /health`; everything else → 404.
- Cloudflare Workers behavior is preserved (`wrangler dev` / `wrangler deploy` keep working).
- OAuth refresh-token rotation must be serialized: in-process promise lock + optimistic concurrency write, bounded to 5 attempts.
- All configuration via environment variables: shared `OURA_CLIENT_ID`, `OURA_CLIENT_SECRET`, `MCP_SECRET`, optional seed `OURA_TOKENS_B64`; YC adds `STATE_BUCKET`, `STATE_OBJECT` (default `oura-mcp-state.json`); GCP adds `GCS_BUCKET`, `GCS_OBJECT` (default `oura-mcp-state.json`).
- Single-user deployment; state object shape: `{ "states": { "<state>": <expiryEpochMs> }, "tokens": { "accessToken": str, "refreshToken": str, "expiresAt": epochMs } | null }`.
- `package.json` must be included in the YC function zip (ESM `"type": "module"` must apply).

## Review Focus

1. **YC Object Storage may reject or ignore `If-Match` on PUT** — expected behavior: treat 412 as "another writer won" (`{ok:false}` → retry), treat any other unexpected status as a thrown error with status+body; never crash the request loop. Pinned by Task 3 test `put 412 returns ok:false` and `put unexpected status throws`.
2. **YC direct function-URL invocation has no path** — expected: routing falls back to `?op=mcp|login|callback|health`; a request with no path and no `op` gets 404. Pinned by Task 4 tests `event without url falls back to op query param` and `handler returns 404 for unknown op`.
3. **GCF metadata-server token failure (cold start outside GCP)** — expected: thrown error surfaces as HTTP 500 with the original message, not a hang. Pinned by Task 5 test `metadata failure propagates`.
4. **Host/proto reconstruction for OAuth redirect_uri behind gateways** — expected: `/login` redirect and `/callback` exchange use the public `Host` (or `x-forwarded-host`) and `x-forwarded-proto`, not an internal host. Pinned by Task 4 test `login redirect uses public host` (YC) and Task 6 test `callback url uses forwarded host` (GCF).
5. **YC response header filtering** — YC strips `Host`, `Authorization`, `Cookie`, etc. from responses; we only ever emit `content-type` and `location`, so nothing to fix, but `responseToProxy` must not emit `set-cookie`-style multi-value headers. Pinned by Task 4 test `response headers serialized as flat strings`.

---

### Task 1: Extract shared core from the Cloudflare worker

**Files:**
- Create: `src/core.js`
- Modify: `src/index.js`
- Test: `test/core.test.js`

**Interfaces:**
- Consumes: `handleRpc`, `rpcError`, `COLLECTIONS` from `./tools.js` (unchanged).
- Produces:
  - `handleRequest(req: Request, env: object, store: object): Promise<Response>` — full routing (`/health`, `/<secret>/login`, `/callback`, `/<secret>/mcp`), JSON-RPC dispatch via `handleRpc(m, api)`, batch array support, 202 for empty responses.
  - `makeApi(store: object): { get(path, params), raw(args) }` — same shape as today; `bearer()` calls `store.accessToken()`.
  - `store` interface (already implemented by the Durable Object): `saveState(state)`, `consumeState(state) → boolean`, `saveTokens(t)`, `isConnected() → boolean`, `accessToken() → Promise<string>`.
  - `page(title, body, status=200)`, `safeEqual(a,b)`, `SCOPES` are exported from `core.js` for reuse by adapters (error pages, redirect building).

- [ ] **Step 1: Write the failing test** — `test/core.test.js`, style of `test/analysis.test.js` (`node:test` + `node:assert/strict`):
  - `health returns ok`: `handleRequest(new Request("https://x/health"), {}, fakeStore)` → status 200, body `"ok"`.
  - `unknown path 404`: request to `https://x/nope` → 404.
  - `wrong secret 404`: `POST https://x/bad/mcp` with env `{MCP_SECRET: "s3cret"}` → 404.
  - `mcp dispatches tools/call`: env `{MCP_SECRET: "s3cret"}`, POST `https://x/s3cret/mcp` body `{"jsonrpc":"2.0","id":1,"method":"ping"}` → 200 JSON with `{id:1}`; assert `fakeStore.accessToken` was called at most once for a `tools/call` (not for `ping`).
  - `login redirects to oura authorize with redirect_uri`: GET `https://gw.example.com/s3cret/login` → 302, `location` starts with `https://cloud.ouraring.com/oauth/authorize`, contains `redirect_uri=https%3A%2F%2Fgw.example.com%2Fcallback`, and `fakeStore.saveState` was called.
  - `callback exchanges code and saves tokens`: GET `https://gw.example.com/callback?code=c&state=st` with `fakeStore.consumeState → true` and `fetchImpl` stubbed (inject via option, see Step 3) returning `{ok:true, json:async()=>({access_token:"a",refresh_token:"r",expires_in:86400})}` → 200 page, `fakeStore.saveTokens` called with `{accessToken:"a", refreshToken:"r", expiresAt: now+86400000}`.
  - `callback rejects consumed state`: `consumeState → false` → 400.
  - fakeStore: plain object with the 5 methods recording calls, `accessToken: async () => "tok"`.
- [ ] **Step 2: Run test to verify it fails** — Run: `node --test test/core.test.js`. Expected: FAIL (`Cannot find module .../src/core.js`).
- [ ] **Step 3: Implement `src/core.js`** — move verbatim from `src/index.js`: `SCOPES`, `page`, `startLogin(req, env, store)`, `finishLogin(req, env, store, fetchImpl = fetch)`, `safeEqual`, `makeApi(store)` (replace `env.TOKENS.get(...).accessToken()` with `store.accessToken()`), and a new `handleRequest(req, env, store, fetchImpl = fetch)` containing the current `fetch` handler body with `stub` replaced by `store`. Keep `Response.json` usage only if Node-22-safe (it is); batch handling unchanged.
- [ ] **Step 4: Slim `src/index.js`** — keep the `TokenStore` Durable Object class exactly as is (its internals are still the Cloudflare implementation); replace the default export with `export default { fetch: (req, env) => handleRequest(req, env, env.TOKENS.get(env.TOKENS.idFromName("main"))) }` and delete the moved code. Imports come from `./core.js`.
- [ ] **Step 5: Run all tests** — Run: `npm test`. Expected: PASS (existing `test/tools.test.js`, `test/analysis.test.js` untouched and green; new core tests green).
- [ ] **Step 6: Commit** — `git add src/core.js src/index.js test/core.test.js && git commit -m "refactor: extract platform-independent core from worker entry"`.

### Task 2: Shared KV-backed token store (`createKvTokenStore`) and Durable Object refactor

**Files:**
- Create: `src/stores/kv-token-store.js`
- Modify: `src/index.js` (TokenStore becomes a thin adapter)
- Test: `test/token-store.test.js`

**Interfaces:**
- Produces:
  - `createKvTokenStore(kv, env, opts = {})` where `kv = { read(): Promise<{found:boolean, value:any|null, etag:any}>, write(value, etag): Promise<{ok:boolean}> }`, `opts = { fetchImpl = fetch, tokenUrl = "https://api.ouraring.com/oauth/token", now = () => Date.now(), serialize = defaultInProcessLock }`. Returns the 5-method store interface above. All mutations are read-modify-write of the whole state object with `etag`; `{ok:false}` triggers re-read + bounded retry (5 attempts). Seeds tokens from `env.OURA_TOKENS_B64` (base64 JSON `{accessToken, refreshToken, expiresAt}`) when the KV value has none and persists the seed. `accessToken()` refreshes when `expiresAt - now() < 300000` (5 min), rotating `refresh_token`, `expiresAt = now() + expires_in*1000`; on precondition conflict, re-read and prefer a value whose `tokens.expiresAt` is in the future (another instance refreshed).
  - `durableKv(ctx)` — adapter mapping `ctx.storage` (single key `"state"`) to the KV contract; `read()` → `{found, value, etag: found ? 1 : 0}`, `write()` always `{ok:true}` (Durable Object `blockConcurrencyWhile` already serializes).
- Consumes: nothing new.

- [ ] **Step 1: Write the failing test** — `test/token-store.test.js` with an in-memory fake KV (value + etag counter, `write` bumps etag, optional fail-first-N behavior) and stubbed `fetchImpl`/`now`:
  - `seeds tokens from OURA_TOKENS_B64 and persists`: env `{OURA_TOKENS_B64: btoa(JSON.stringify({accessToken:"a",refreshToken:"r",expiresAt: now+9e6}))}` → `accessToken()` returns `"a"` and KV now contains those tokens.
  - `refreshes when within 5 minutes of expiry`: seeded token expiring in 1 min; `fetchImpl` returns new `{access_token:"a2", refresh_token:"r2", expires_in:86400}` → returns `"a2"`, KV updated, fetch called once (second `accessToken()` call does not refetch).
  - `consumeState returns true once then false`: `saveState("s")` → `consumeState("s")` true → `consumeState("s")` false.
  - `consumeState rejects expired state`: save with `now` advanced past 10 min → false.
  - `retries write after precondition conflict`: KV write fails once with `{ok:false}` → `saveTokens` still succeeds, read-modify-write loop re-read (assert final KV content and that write was called twice).
  - `adopts another instance's refresh on conflict`: KV write always fails; after first failed refresh attempt, KV is pre-seeded by "another instance" with future `expiresAt` → `accessToken()` resolves with that token without successful local refresh.
  - `gives up after 5 attempts`: KV write always fails and no rival tokens → `accessToken()` rejects.
- [ ] **Step 2: Run test to verify it fails** — Run: `node --test test/token-store.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `src/stores/kv-token-store.js`** per the contract above. Default `serialize`: promise-chain lock (`let tail = Promise.resolve(); (fn) => { const p = tail.then(fn); tail = p.catch(()=>{}); return p; }`). Read-modify-write helper `mutate(fn)` implements the retry loop.
- [ ] **Step 4: Refactor `src/index.js`** — `TokenStore` keeps the same 5 public methods and constructor signature; internals become `#store = createKvTokenStore(durableKv(this.ctx), this.env, { serialize: (fn) => this.ctx.blockConcurrencyWhile(fn) })` with each method delegating. `handleRequest` wiring unchanged.
- [ ] **Step 5: Run all tests** — Run: `npm test`. Expected: PASS (core tests from Task 1 still green — the fake store API is unchanged).
- [ ] **Step 6: Commit** — `git add src/stores/kv-token-store.js src/index.js test/token-store.test.js && git commit -m "feat: shared KV token store with optimistic concurrency; DO delegates to it"`.

### Task 3: Yandex Object Storage KV backend

**Files:**
- Create: `src/stores/yc-kv.js`
- Test: `test/token-store.test.js` (append) or `test/yc-kv.test.js`

**Interfaces:**
- Produces: `createYcKv({ iamToken, bucket, object = "oura-mcp-state.json", endpoint = "https://storage.yandexcloud.net", fetchImpl = fetch })` → KV contract.
  - `read()`: `GET {endpoint}/{bucket}/{object}`, header `Authorization: Bearer <iamToken>` → 200 → `{found:true, value: JSON.parse(text), etag: res.headers.get("etag")}`; 404 → `{found:false, value:null, etag:null}`; other status → throw `Object Storage GET ${res.status}: ${text.slice(0,200)}`.
  - `write(value, etag)`: `PUT {endpoint}/{bucket}/{object}` with `content-type: application/json`, `If-Match: <etag>` only when `etag != null`; body `JSON.stringify(value)` → 2xx → `{ok:true}`; 412 → `{ok:false}`; other → throw (same format).

- [ ] **Step 1: Write the failing test** (fake `fetchImpl` capturing method/url/headers/body):
  - `read returns parsed value and etag`: 200 with JSON + `etag: "abc"` header.
  - `read handles missing object`: 404 → `{found:false}`.
  - `read throws on unexpected status`: 403 → throws with status in message.
  - `write sends If-Match and JSON body`: PUT observed with `if-match: "abc"`, body stringified.
  - `write omits If-Match when etag is null` (first write).
  - `put 412 returns ok:false`.
  - `put unexpected status throws`.
- [ ] **Step 2: Run test to verify it fails** — Run: `node --test test/yc-kv.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement `src/stores/yc-kv.js`** per contract.
- [ ] **Step 4: Run test to verify it passes** — Run: `node --test test/yc-kv.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** — `git add src/stores/yc-kv.js test/yc-kv.test.js && git commit -m "feat: Yandex Object Storage KV backend (IAM bearer, If-Match)"`.

### Task 4: Yandex Cloud Functions entry point

**Files:**
- Create: `src/yc.js`
- Test: `test/yc.test.js`

**Interfaces:**
- Consumes: `handleRequest` (Task 1), `createKvTokenStore` (Task 2), `createYcKv` (Task 3).
- Produces:
  - `ycEventToRequest(event: object): Request` — pure. pathname: `event.url` starting with `/` → parse against `https://yc.internal`; else greedy `event.pathParams?.proxy ?? event.pathParameters?.proxy` → `"/"+proxy`; else `event.queryStringParameters?.op` → `"/"+op`; else `"/"`. Query rebuilt from `event.multiValueQueryStringParameters` (arrays) else `event.queryStringParameters` (dict). Headers from `event.headers`. Body: `event.body`, base64-decoded when `event.isBase64Encoded`. Method `event.httpMethod ?? "GET"`. URL: `${proto}://${host}${pathname}?${query}` where `host = headers.Host ?? headers.host`, `proto = headers["x-forwarded-proto"] ?? "https"`.
  - `responseToProxy(res: Response): {statusCode, headers, body?, isBase64Encoded:false}` — headers flattened to `string→string` via `res.headers.entries()`; body `await res.text()` only when status is not 202/204; omit `body` otherwise.
  - `handler(event, context): Promise<{statusCode, headers, body?, isBase64Encoded}>` — builds store per invocation via `createKvTokenStore(createYcKv({iamToken: context?.token, bucket: env.STATE_BUCKET, object: env.STATE_OBJECT}), env)`; calls `handleRequest`; wraps errors → 500 `{statusCode:500, body:"Internal error: <message>"}`. Missing `STATE_BUCKET` or `context.token` → 500 with a clear setup message. Exports named `handler` AND `export default handler` (YC entrypoint `yc.handler`).
  - Store/cache note: `ycEventToRequest`/`responseToProxy` are exported precisely for tests.

- [ ] **Step 1: Write the failing test** `test/yc.test.js`:
  - `event with url builds Request`: `event = {httpMethod:"POST", url:"/s3cret/mcp", headers:{Host:"gw.example.net","content-type":"application/json"}, body:'{"jsonrpc":"2.0","id":1,"method":"ping"}', isBase64Encoded:false, queryStringParameters:{}}` → Request with `method POST`, `url https://gw.example.net/s3cret/mcp`, body preserved.
  - `event without url falls back to op query param`: no `url`, no `pathParams`, `queryStringParameters:{op:"mcp"}` → path `/mcp`; no `op` → `/`.
  - `greedy pathParams used when url absent`: `pathParams:{proxy:"s3cret/login"}` → `https://host/s3cret/login`.
  - `base64 body decoded`: `body: btoa("ping")`, `isBase64Encoded:true` → body `"ping"`.
  - `query rebuilt from multiValueQueryStringParameters`: `{code:["c"]}` → url contains `code=c`.
  - `responseToProxy serializes json and flat headers`: `Response.json({x:1}, {status:200, headers:{"content-type":"application/json"}})` → `{statusCode:200, headers:{"content-type":"application/json"}, body:'{"x":1}', isBase64Encoded:false}`.
  - `responseToProxy omits body for 202`.
  - `handler returns 404 for unknown op`: invoke exported `handler` with minimal event → `{statusCode:404}`.
  - `handler wires store: mcp ping returns 200`: event POST `/s3cret/mcp` with `context:{token:"iam"}`, env `{MCP_SECRET:"s3cret", STATE_BUCKET:"b"}` and `fetchImpl` stubbed at module level for Object Storage GET (404) — `ping` needs no store access → 200.
- [ ] **Step 2: Run test to verify it fails** — Run: `node --test test/yc.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement `src/yc.js`** per contracts. `fetchImpl`/tokenUrl injection for `createKvTokenStore` defaults are fine here (real `fetch`); only `ycEventToRequest` and `responseToProxy` need purity for tests, plus `handler` testable with a fake `context` and real `fetch` (ping path never hits Object Storage).
- [ ] **Step 4: Run all tests** — Run: `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** — `git add src/yc.js test/yc.test.js && git commit -m "feat: Yandex Cloud Functions entry point with API Gateway event adapter"`.

### Task 5: Google Cloud Storage KV backend

**Files:**
- Create: `src/stores/gcs-kv.js`
- Test: `test/gcs-kv.test.js`

**Interfaces:**
- Produces: `createGcsKv({ bucket, object = "oura-mcp-state.json", fetchImpl = fetch, metadataUrl = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token" })` → KV contract.
  - Bearer token: GET `metadataUrl` with header `metadata-flavor: Google`; cache `{token, expiresAt}` in module-scoped Map keyed by `metadataUrl` (reuse until 60 s before expiry).
  - `read()`: `GET https://storage.googleapis.com/storage/v1/b/{bucket}/o/{encodeURIComponent(object)}?alt=media` → 200 → `{found:true, value:JSON.parse(text), etag: res.headers.get("x-goog-generation")}`; 404 → `{found:false,...}`; other → throw `GCS GET ${res.status}: ...`.
  - `write(value, etag)`: `POST https://storage.googleapis.com/upload/storage/v1/b/{bucket}/o?uploadType=media&name={enc}` + `&ifGenerationMatch=${etag}` (etag numeric string from read) or `&ifGenerationMatch=0` when `etag == null`; `content-type: application/json`; 2xx → `{ok:true}`; 412 → `{ok:false}`; other → throw.

- [ ] **Step 1: Write the failing test** (fake `fetchImpl`; separate `metadataUrl` per test to dodge the cache):
  - `fetches and caches metadata token`: two reads → one metadata call, `authorization: Bearer tok` on both.
  - `read returns value and x-goog-generation etag`.
  - `read handles 404`.
  - `write uses ifGenerationMatch from etag` and `write uses ifGenerationMatch=0 when etag null`.
  - `put 412 returns ok:false`; `metadata failure propagates`: metadata 500 → `read()` rejects.
- [ ] **Step 2: Run test to verify it fails** — Run: `node --test test/gcs-kv.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement `src/stores/gcs-kv.js`**.
- [ ] **Step 4: Run test** — Run: `node --test test/gcs-kv.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** — `git add src/stores/gcs-kv.js test/gcs-kv.test.js && git commit -m "feat: GCS KV backend with metadata-server auth and ifGenerationMatch"`.

### Task 6: Google Cloud Functions gen2 entry point

**Files:**
- Create: `src/gcp.js`
- Test: `test/gcp.test.js`

**Interfaces:**
- Consumes: `handleRequest` (Task 1), `createKvTokenStore` (Task 2), `createGcsKv` (Task 5).
- Produces:
  - `nodeReqToRequest(req): Promise<Request>` — pure-ish converter: URL `${proto}://${host}${req.originalUrl ?? req.url}` with `proto = req.headers["x-forwarded-proto"] ?? "https"`, `host = req.headers["x-forwarded-host"] ?? req.headers.host`; method `req.method`; headers from `req.headers`; body collected via `for await (const chunk of req)` → `Buffer.concat(chunks).toString("utf8")` (empty → no body).
  - `applyResponseToNodeRes(nodeRes, webRes): Promise<void>` — sets `statusCode`, each header via `nodeRes.setHeader`, ends with `await webRes.text()` (or bare `end()` for 202/204).
  - `gcpHandler(req, res): Promise<void>` — builds store `createKvTokenStore(createGcsKv({bucket: env.GCS_BUCKET, object: env.GCS_OBJECT}), env)` (env from `process.env`), `handleRequest`, errors → 500 text `Internal error: <message>`; missing `GCS_BUCKET` → 500 setup message. Exports named `gcpHandler` AND `export default gcpHandler`.

- [ ] **Step 1: Write the failing test** `test/gcp.test.js` with a minimal fake Node req (an async-iterable object with `method`, `url`, `headers`) and fake res capturing `statusCode`, headers, body:
  - `converts req with forwarded host`: `req = {method:"POST", url:"/s3cret/mcp", headers:{host:"internal", "x-forwarded-host":"fn.example.com", "x-forwarded-proto":"https"}, [Symbol.asyncIterator] over one chunk}` → Request url `https://fn.example.com/s3cret/mcp` with body.
  - `callback url uses forwarded host` (Review Focus #4): handler with fake req to `/callback?code=c&state=st`, `process.env` stub `{MCP_SECRET:"s3cret", GCS_BUCKET:"b"}`; store's `consumeState → false` (pre-seed `createGcsKv` fetch stub? no — instead assert only status 400 reached and that no exception escapes) → res gets 400; more useful: `mcp ping returns 200 end-to-end`: fake req POST `/s3cret/mcp`, ping body → res 200, body contains `"jsonrpc"`.
  - `applyResponseToNodeRes sets status headers body`.
  - `missing GCS_BUCKET yields 500 with setup hint`.
- [ ] **Step 2: Run test to verify it fails** — Run: `node --test test/gcp.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement `src/gcp.js`**.
- [ ] **Step 4: Run all tests** — Run: `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** — `git add src/gcp.js test/gcp.test.js && git commit -m "feat: Google Cloud Functions gen2 entry point"`.

### Task 7: Deploy artifacts and documentation

**Files:**
- Create: `deploy/yc/api-gateway.yaml`, `deploy/yc/deploy.ps1`, `deploy/gcp/deploy.ps1`, `.gcloudignore`
- Modify: `README.md`

**Interfaces:** Consumes all prior tasks (entry points `yc.handler`, `gcpHandler`; env vars).

- [ ] **Step 1: `deploy/yc/api-gateway.yaml`** — OpenAPI 3.0 spec: `servers: [{url: "https://__GATEWAY_DOMAIN__"}]`; single route `/{proxy+}` with `x-yc-apigateway-any-method` (covers GET/POST) → `x-yc-apigateway-integration: {type: cloud_functions, function_id: __FUNCTION_ID__, service_account_id: __SA_ID__, payload_format_version: "0.1"}`; greedy `proxy` parameter declared in `parameters`. `/health` reachable as `/{proxy+}` with proxy=`health` (no special route needed).
- [ ] **Step 2: `deploy/yc/deploy.ps1`** — param block (`$FunctionName="gk-oura-mcp"`, `$Bucket`, `$StateObject`, `$ClientId`, `$ClientSecret`, `$McpSecret`, `$ServiceAccountId`, `$GatewayName`); steps: (1) create zip `function.zip` containing `package.json`, `yc.js`, `src/` via `Compress-Archive` from a staging dir; (2) `yc serverless function create --name=$FunctionName` (tolerate already-exists); (3) `yc serverless function version create --function-name=$FunctionName --runtime=nodejs22 --entrypoint=yc.handler --source-path=function.zip --memory=128m --execution-timeout=30s --concurrency=1 --service-account-id=$ServiceAccountId --environment="OURA_CLIENT_ID=$ClientId,OURA_CLIENT_SECRET=$ClientSecret,MCP_SECRET=$McpSecret,STATE_BUCKET=$Bucket,STATE_OBJECT=$StateObject"`; (4) substitute placeholders in the spec (`__FUNCTION_ID__` from `yc serverless function get`, `__SA_ID__`, `__GATEWAY_DOMAIN__` left for user) and `yc serverless api-gateway create --name=$GatewayName --spec=...` (or update if exists); (5) print the resulting public URL `https://<domain>/<McpSecret>/mcp` and remind to register `https://<domain>/callback` in the Oura app and grant the SA `storage.uploader` on `$Bucket`.
- [ ] **Step 3: `deploy/gcp/deploy.ps1`** — param block (`$Project`, `$Region="europe-west1"`, `$FunctionName="gk-oura-mcp"`, `$GcsBucket`, `$GcsObject`, `$ClientId`, `$ClientSecret`, `$McpSecret`); steps: (1) verify `.gcloudignore` excludes `test/`, `docs/`, `assets/`, `deploy/`, `node_modules/`, `wrangler.jsonc`, `.git/`; (2) `gcloud functions deploy $FunctionName --gen2 --runtime=nodejs22 --region=$Region --source=. --entry-point=gcpHandler --trigger-http --allow-unauthenticated --set-build-env-vars="GOOGLE_FUNCTION_SOURCE=src/gcp.js" --set-env-vars="OURA_CLIENT_ID=$ClientId,OURA_CLIENT_SECRET=$ClientSecret,MCP_SECRET=$McpSecret,GCS_BUCKET=$GcsBucket,GCS_OBJECT=$GcsObject"`; (3) print the function URL and remind: grant the function's runtime SA `roles/storage.objectAdmin` on `$GcsBucket`, register `https://<region>-<project>.cloudfunctions.net/$FunctionName/callback` in the Oura app; note the ESM caveat (functions-framework ≥3 required; if the build fails on `"type":"module"`, pin the framework version in the build or convert entry to CJS).
- [ ] **Step 4: README** — add a "Deploy anywhere" section: table mapping env vars per platform, both deploy recipes (short), redirect-URI registration step, concurrency=1 note for YC, and the API-Gateway domain note. Keep existing Cloudflare content intact.
- [ ] **Step 5: Run full suite** — Run: `npm test`. Expected: PASS.
- [ ] **Step 6: Commit** — `git add deploy .gcloudignore README.md && git commit -m "docs+ci: deploy recipes for Yandex Cloud Functions and GCF gen2"`.

## Self-review notes

- Spec coverage: design doc items map to Tasks 1–6 (core, store unification, 2 KV backends, 2 adapters) + Task 7 (deploy, redirect URIs, README); race-safety = Task 2 contract + Review Focus #1; `OURA_TOKENS_B64` fallback = Task 2; tests stay on `node --test` (all tasks).
- Interfaces pinned: store 5-method interface (Task 1), KV contract (Task 2), converter/handler exports per adapter (Tasks 4, 6).
- Known open runtime risks carried in Review Focus #1 (If-Match support), and Task 7 Step 3 (ESM/functions-framework).

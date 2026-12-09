// Google Cloud Functions gen2 entry point (Node.js 22, HTTP-triggered).
// Deploy with: gcloud functions deploy ... --entry-point=gcpHandler --set-build-env-vars=GOOGLE_FUNCTION_SOURCE=src/gcp.js
// Token state lives in a GCS bucket; the service account token comes from the
// metadata server, so the function's runtime service account needs objectAdmin
// (or objectCreator+objectViewer) on that bucket.
import { handleRequest } from "./core.js";
import { createKvTokenStore } from "./stores/kv-token-store.js";
import { createGcsKv } from "./stores/gcs-kv.js";

// Node (Express-style) req → Web Request. Exported for tests.
export async function nodeReqToRequest(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    total += chunks[chunks.length - 1].length;
    if (total > 32 * 1024 * 1024) throw new Error("Request body too large");
  }
  const body = total ? Buffer.concat(chunks, total).toString("utf8") : undefined;

  const proto = req.headers["x-forwarded-proto"] ?? "https";
  const host = req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost";
  const path = req.originalUrl ?? req.url;

  return new Request(`${proto}://${host}${path}`, {
    method: req.method,
    headers: req.headers,
    body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
  });
}

// Web Response → Node (Express-style) res. Exported for tests.
export async function applyResponseToNodeRes(nodeRes, webRes) {
  nodeRes.statusCode = webRes.status;
  for (const [k, v] of webRes.headers.entries()) nodeRes.setHeader(k, v);
  if (webRes.status === 202 || webRes.status === 204) {
    nodeRes.end();
  } else {
    nodeRes.end(await webRes.text());
  }
}

// Defer store construction until a route actually touches it, so /health, 404s
// and `ping` answer even before GCS_BUCKET is configured.
const lazyStore = () => {
  let inner;
  return {
    saveState: async (s) => ((inner ??= buildStore()).saveState(s)),
    consumeState: async (s) => ((inner ??= buildStore()).consumeState(s)),
    saveTokens: async (t) => ((inner ??= buildStore()).saveTokens(t)),
    isConnected: async () => ((inner ??= buildStore()).isConnected()),
    accessToken: async () => ((inner ??= buildStore()).accessToken()),
  };
};

function buildStore() {
  const env = process.env;
  if (!env.GCS_BUCKET) {
    throw new Error("GCS_BUCKET is not set: create a Cloud Storage bucket and set the GCS_BUCKET environment variable.");
  }
  return createKvTokenStore(createGcsKv({ bucket: env.GCS_BUCKET, object: env.GCS_OBJECT }), env);
}

export const gcpHandler = async (req, res) => {
  try {
    const webRes = await handleRequest(await nodeReqToRequest(req), process.env, lazyStore());
    await applyResponseToNodeRes(res, webRes);
  } catch (e) {
    res.statusCode = 500;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(`Internal error: ${e?.message ?? e}`);
  }
};

export default gcpHandler;

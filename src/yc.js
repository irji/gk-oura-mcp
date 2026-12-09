// Yandex Cloud Functions entry point (runtime nodejs22).
// Deploy behind Yandex API Gateway with the cloud_functions extension
// (payload_format_version 0.1); direct function-URL calls work too via ?op=.
// Event: {httpMethod, headers, body, isBase64Encoded, url|pathParams.proxy, queryStringParameters}
// Answer: {statusCode, headers, body?, isBase64Encoded}
import { handleRequest } from "./core.js";
import { createKvTokenStore } from "./stores/kv-token-store.js";
import { createYcKv } from "./stores/yc-kv.js";

// Turn the API Gateway proxy event (v0.1) into a Web Request. Pure, exported for tests.
// Path resolution order: event.url (actual request path), then the greedy {proxy+}
// path parameter, then a plain ?op=<endpoint> query parameter (direct invocation).
export function ycEventToRequest(event) {
  const headers = event.headers ?? {};
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;

  let pathname;
  if (typeof event.url === "string" && event.url.startsWith("/")) {
    pathname = new URL(event.url, "https://yc.internal").pathname;
  } else {
    const proxy = event.pathParams?.proxy ?? event.pathParameters?.proxy;
    if (typeof proxy === "string" && proxy.length) pathname = `/${proxy}`;
    else pathname = `/${event.queryStringParameters?.op ?? ""}`.replace(/\/+$/, "") || "/";
  }

  const search = new URLSearchParams();
  const multi = event.multiValueQueryStringParameters;
  if (multi) {
    for (const [k, vs] of Object.entries(multi)) for (const v of vs ?? []) search.append(k, v);
  } else if (event.queryStringParameters) {
    for (const [k, v] of Object.entries(event.queryStringParameters)) search.append(k, v);
  }

  const host = lower.host ?? "localhost";
  const proto = lower["x-forwarded-proto"] ?? "https";
  const qs = search.toString();
  const body = event.body == null ? undefined : event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;

  return new Request(`${proto}://${host}${pathname}${qs ? "?" + qs : ""}`, {
    method: event.httpMethod ?? "GET",
    headers,
    body: ["GET", "HEAD"].includes(event.httpMethod ?? "GET") ? undefined : body,
  });
}

// Web Response → the JSON structure Cloud Functions turns into an HTTP answer. Pure, exported for tests.
export async function responseToProxy(res) {
  const headers = {};
  for (const [k, v] of res.headers.entries()) headers[k] = v;
  const proxy = { statusCode: res.status, headers, isBase64Encoded: false };
  if (res.status !== 202 && res.status !== 204) proxy.body = await res.text();
  return proxy;
}

// Defer store construction until a route actually touches it, so /health, 404s and
// `ping` answer even before STATE_BUCKET / service account are configured.
const lazyStore = (context) => {
  let inner;
  return {
    saveState: async (s) => ((inner ??= buildStore(context)).saveState(s)),
    consumeState: async (s) => ((inner ??= buildStore(context)).consumeState(s)),
    saveTokens: async (t) => ((inner ??= buildStore(context)).saveTokens(t)),
    isConnected: async () => ((inner ??= buildStore(context)).isConnected()),
    accessToken: async () => ((inner ??= buildStore(context)).accessToken()),
  };
};

function buildStore(context) {
  const env = process.env;
  if (!env.STATE_BUCKET) {
    throw new Error("STATE_BUCKET is not set: create a Yandex Object Storage bucket and set the STATE_BUCKET environment variable.");
  }
  if (!context?.token) {
    throw new Error("context.token is missing: attach a service account to the function version and grant it storage.uploader on the bucket.");
  }
  return createKvTokenStore(createYcKv({ iamToken: context.token, bucket: env.STATE_BUCKET, object: env.STATE_OBJECT }), env);
}

export const handler = async (event, context) => {
  try {
    const res = await handleRequest(ycEventToRequest(event), process.env, lazyStore(context));
    return await responseToProxy(res);
  } catch (e) {
    return { statusCode: 500, headers: { "content-type": "text/plain; charset=utf-8" }, body: `Internal error: ${e?.message ?? e}`, isBase64Encoded: false };
  }
};

export default handler;

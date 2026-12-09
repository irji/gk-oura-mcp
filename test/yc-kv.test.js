import { test } from "node:test";
import assert from "node:assert/strict";
import { createYcKv } from "../src/stores/yc-kv.js";

const responder = (status, body, headers = {}) => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    return { ok: status >= 200 && status < 300, status, text: async () => body, headers: { get: (k) => headers[k.toLowerCase()] ?? null } };
  };
  return { calls, fetchImpl };
};

test("read returns parsed value and etag", async () => {
  const { calls, fetchImpl } = responder(200, '{"tokens":null}', { etag: '"abc"' });
  const kv = createYcKv({ iamToken: "iam", bucket: "bkt", fetchImpl });
  const r = await kv.read();
  assert.deepEqual(r, { found: true, value: { tokens: null }, etag: '"abc"' });
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "https://storage.yandexcloud.net/bkt/oura-mcp-state.json");
  assert.equal(calls[0].headers.authorization, "Bearer iam");
});

test("read handles missing object", async () => {
  const { fetchImpl } = responder(404, "nope");
  const kv = createYcKv({ iamToken: "iam", bucket: "bkt", fetchImpl });
  assert.deepEqual(await kv.read(), { found: false, value: null, etag: null });
});

test("read throws on unexpected status", async () => {
  const { fetchImpl } = responder(403, "denied");
  const kv = createYcKv({ iamToken: "iam", bucket: "bkt", fetchImpl });
  await assert.rejects(() => kv.read(), /Object Storage GET 403: denied/);
});

test("read throws on invalid JSON body", async () => {
  const { fetchImpl } = responder(200, "not json");
  const kv = createYcKv({ iamToken: "iam", bucket: "bkt", fetchImpl });
  await assert.rejects(() => kv.read(), /parse/);
});

test("write sends If-Match and JSON body", async () => {
  const { calls, fetchImpl } = responder(200, "");
  const kv = createYcKv({ iamToken: "iam", bucket: "bkt", fetchImpl });
  const r = await kv.write({ a: 1 }, '"abc"');
  assert.deepEqual(r, { ok: true });
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].headers["if-match"], '"abc"');
  assert.equal(calls[0].headers["content-type"], "application/json");
  assert.equal(calls[0].body, '{"a":1}');
});

test("write omits If-Match when etag is null", async () => {
  const { calls, fetchImpl } = responder(200, "");
  const kv = createYcKv({ iamToken: "iam", bucket: "bkt", fetchImpl });
  await kv.write({ a: 1 }, null);
  assert.equal(calls[0].headers["if-match"], undefined);
});

test("put 412 returns ok:false", async () => {
  const { fetchImpl } = responder(412, "precondition");
  const kv = createYcKv({ iamToken: "iam", bucket: "bkt", fetchImpl });
  assert.deepEqual(await kv.write({ a: 1 }, '"abc"'), { ok: false });
});

test("put unexpected status throws", async () => {
  const { fetchImpl } = responder(403, "denied");
  const kv = createYcKv({ iamToken: "iam", bucket: "bkt", fetchImpl });
  await assert.rejects(() => kv.write({ a: 1 }, '"abc"'), /Object Storage PUT 403: denied/);
});

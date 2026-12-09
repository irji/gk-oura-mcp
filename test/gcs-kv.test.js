import { test } from "node:test";
import assert from "node:assert/strict";
import { createGcsKv } from "../src/stores/gcs-kv.js";

let metaCounter = 0;

const responder = (status, body, headers = {}, { metadataStatus = 200, metadataBody } = {}) => {
  const calls = [];
  const metadataUrl = `http://metadata.test/t${++metaCounter}`;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers ?? {}, body: init.body });
    if (String(url) === metadataUrl) {
      if (metadataStatus !== 200) return { ok: false, status: metadataStatus, text: async () => "boom", headers: { get: () => null } };
      return { ok: true, status: 200, text: async () => "", json: async () => metadataBody ?? { access_token: "tok", expires_in: 3600 } };
    }
    return { ok: status >= 200 && status < 300, status, text: async () => body, headers: { get: (k) => headers[k.toLowerCase()] ?? null } };
  };
  return { calls, fetchImpl, metadataUrl };
};

const BASE = { bucket: "bkt", object: "state.json" };

test("fetches and caches metadata token", async () => {
  const { calls, fetchImpl, metadataUrl } = responder(200, '{"tokens":null}', { "x-goog-generation": "7" });
  const kv = createGcsKv({ ...BASE, fetchImpl, metadataUrl });
  await kv.read();
  await kv.read();
  const metaCalls = calls.filter((c) => c.url === metadataUrl);
  const dataCalls = calls.filter((c) => c.url !== metadataUrl);
  assert.equal(metaCalls.length, 1);
  assert.equal(dataCalls.length, 2);
  assert.equal(dataCalls[0].headers.authorization, "Bearer tok");
  assert.equal(dataCalls[0].headers["metadata-flavor"], undefined);
});

test("read returns value and x-goog-generation etag", async () => {
  const { calls, fetchImpl, metadataUrl } = responder(200, '{"tokens":null}', { "x-goog-generation": "7" });
  const kv = createGcsKv({ ...BASE, fetchImpl, metadataUrl });
  const r = await kv.read();
  assert.deepEqual(r, { found: true, value: { tokens: null }, etag: "7" });
  assert.equal(calls.find((c) => c.url !== metadataUrl).url, "https://storage.googleapis.com/storage/v1/b/bkt/o/state.json?alt=media");
});

test("read handles 404", async () => {
  const { fetchImpl, metadataUrl } = responder(404, "nope");
  const kv = createGcsKv({ ...BASE, fetchImpl, metadataUrl });
  assert.deepEqual(await kv.read(), { found: false, value: null, etag: null });
});

test("write uses ifGenerationMatch from etag", async () => {
  const { calls, fetchImpl, metadataUrl } = responder(200, "");
  const kv = createGcsKv({ ...BASE, fetchImpl, metadataUrl });
  assert.deepEqual(await kv.write({ a: 1 }, "7"), { ok: true });
  const put = calls.find((c) => c.url !== metadataUrl);
  assert.equal(put.method, "POST");
  assert.ok(put.url.startsWith("https://storage.googleapis.com/upload/storage/v1/b/bkt/o?uploadType=media&name=state.json"));
  assert.ok(put.url.includes("ifGenerationMatch=7"));
  assert.equal(put.headers["content-type"], "application/json");
  assert.equal(put.body, '{"a":1}');
});

test("write uses ifGenerationMatch=0 when etag is null", async () => {
  const { calls, fetchImpl, metadataUrl } = responder(200, "");
  const kv = createGcsKv({ ...BASE, fetchImpl, metadataUrl });
  await kv.write({ a: 1 }, null);
  assert.ok(calls.find((c) => c.url !== metadataUrl).url.includes("ifGenerationMatch=0"));
});

test("put 412 returns ok:false", async () => {
  const { fetchImpl, metadataUrl } = responder(412, "precondition");
  const kv = createGcsKv({ ...BASE, fetchImpl, metadataUrl });
  assert.deepEqual(await kv.write({ a: 1 }, "7"), { ok: false });
});

test("put unexpected status throws", async () => {
  const { fetchImpl, metadataUrl } = responder(403, "denied");
  const kv = createGcsKv({ ...BASE, fetchImpl, metadataUrl });
  await assert.rejects(() => kv.write({ a: 1 }, "7"), /GCS PUT 403: denied/);
});

test("metadata failure propagates", async () => {
  const { fetchImpl, metadataUrl } = responder(200, "{}", {}, { metadataStatus: 500 });
  const kv = createGcsKv({ ...BASE, fetchImpl, metadataUrl });
  await assert.rejects(() => kv.read(), /metadata/);
});

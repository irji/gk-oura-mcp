import { test } from "node:test";
import assert from "node:assert/strict";
import { createKvTokenStore, durableKv } from "../src/stores/kv-token-store.js";

const NOW = 1_000_000_000_000;

const fakeKv = () => {
  const kv = {
    value: null,
    etag: 0,
    failWrites: 0,
    writeCalls: 0,
    async read() {
      return kv.value == null ? { found: false, value: null, etag: null } : { found: true, value: structuredClone(kv.value), etag: kv.etag };
    },
    async write(value, etag) {
      kv.writeCalls++;
      if (kv.failWrites > 0) {
        kv.failWrites--;
        return { ok: false };
      }
      if (etag != null && etag !== kv.etag) return { ok: false };
      kv.value = structuredClone(value);
      kv.etag++;
      return { ok: true };
    },
  };
  return kv;
};

const okFetch = (calls) => async () => {
  calls.push(1);
  return { ok: true, status: 200, json: async () => ({ access_token: "a2", refresh_token: "r2", expires_in: 86400 }) };
};

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64");

test("seeds tokens from OURA_TOKENS_B64 and persists", async () => {
  const kv = fakeKv();
  const env = { OURA_TOKENS_B64: b64({ accessToken: "a", refreshToken: "r", expiresAt: NOW + 9e6 }) };
  const s = createKvTokenStore(kv, env, { now: () => NOW });
  assert.equal(await s.accessToken(), "a");
  assert.deepEqual(kv.value.tokens, { accessToken: "a", refreshToken: "r", expiresAt: NOW + 9e6 });
});

test("refreshes when within 5 minutes of expiry and does not refetch afterwards", async () => {
  const kv = fakeKv();
  const env = { OURA_CLIENT_ID: "cid", OURA_CLIENT_SECRET: "csecret", OURA_TOKENS_B64: b64({ accessToken: "a", refreshToken: "r", expiresAt: NOW + 60_000 }) };
  const calls = [];
  const s = createKvTokenStore(kv, env, { now: () => NOW, fetchImpl: okFetch(calls) });
  assert.equal(await s.accessToken(), "a2");
  assert.equal(calls.length, 1);
  assert.equal(kv.value.tokens.accessToken, "a2");
  assert.equal(kv.value.tokens.refreshToken, "r2");
  assert.equal(kv.value.tokens.expiresAt, NOW + 86_400_000);
  assert.equal(await s.accessToken(), "a2");
  assert.equal(calls.length, 1);
});

test("consumeState returns true once then false", async () => {
  const s = createKvTokenStore(fakeKv(), {}, { now: () => NOW });
  await s.saveState("s");
  assert.equal(await s.consumeState("s"), true);
  assert.equal(await s.consumeState("s"), false);
});

test("consumeState rejects expired state", async () => {
  const clock = { t: NOW };
  const s = createKvTokenStore(fakeKv(), {}, { now: () => clock.t });
  await s.saveState("s");
  clock.t += 10 * 60_000 + 1;
  assert.equal(await s.consumeState("s"), false);
});

test("retries write after precondition conflict", async () => {
  const kv = fakeKv();
  kv.failWrites = 1;
  const s = createKvTokenStore(kv, {}, { now: () => NOW });
  await s.saveTokens({ accessToken: "a", refreshToken: "r", expiresAt: NOW + 1000 });
  assert.equal(kv.writeCalls, 2);
  assert.equal(kv.value.tokens.accessToken, "a");
});

test("adopts another instance's refresh on conflict", async () => {
  const kv = fakeKv();
  kv.failWrites = 99;
  const env = { OURA_CLIENT_ID: "cid", OURA_CLIENT_SECRET: "csecret", OURA_TOKENS_B64: b64({ accessToken: "a", refreshToken: "r", expiresAt: NOW + 60_000 }) };
  const calls = [];
  const fetchImpl = async () => {
    calls.push(1);
    // Another instance won the race while our refresh was in flight.
    kv.value = { states: {}, tokens: { accessToken: "rival", refreshToken: "rr", expiresAt: NOW + 8e6 } };
    kv.etag++;
    return { ok: true, status: 200, json: async () => ({ access_token: "a2", refresh_token: "r2", expires_in: 86400 }) };
  };
  const s = createKvTokenStore(kv, env, { now: () => NOW, fetchImpl });
  assert.equal(await s.accessToken(), "rival");
  assert.equal(calls.length, 1);
});

test("gives up after 5 attempts", async () => {
  const kv = fakeKv();
  kv.failWrites = 99;
  const env = { OURA_CLIENT_ID: "cid", OURA_CLIENT_SECRET: "csecret", OURA_TOKENS_B64: b64({ accessToken: "a", refreshToken: "r", expiresAt: NOW + 60_000 }) };
  const calls = [];
  const s = createKvTokenStore(kv, env, { now: () => NOW, fetchImpl: okFetch(calls) });
  await assert.rejects(() => s.accessToken(), /5 attempts/);
  assert.equal(calls.length, 5);
});

test("throws setup hint when nothing is connected", async () => {
  const s = createKvTokenStore(fakeKv(), {}, { now: () => NOW });
  await assert.rejects(() => s.accessToken(), /login/);
});

test("durableKv maps storage to the KV contract", async () => {
  const backing = new Map();
  const storage = {
    async get(k) {
      return backing.get(k);
    },
    async put(k, v) {
      backing.set(k, structuredClone(v));
    },
    async delete(k) {
      backing.delete(k);
    },
  };
  const kv = durableKv({ storage });
  assert.deepEqual(await kv.read(), { found: false, value: null, etag: null });
  assert.deepEqual(await kv.write({ a: 1 }, 1), { ok: true });
  const r = await kv.read();
  assert.equal(r.found, true);
  assert.deepEqual(r.value, { a: 1 });
  assert.equal(r.etag, 1);
});

test("durableKv adopts the legacy tokens key so existing Cloudflare logins survive", async () => {
  const backing = new Map();
  backing.set("tokens", { accessToken: "old", refreshToken: "or", expiresAt: NOW + 9e6 });
  backing.set("state:st", NOW + 60_000);
  const storage = {
    async get(k) {
      return backing.get(k);
    },
    async put(k, v) {
      backing.set(k, structuredClone(v));
    },
    async delete(k) {
      backing.delete(k);
    },
  };
  const kv = durableKv({ storage });
  const r = await kv.read();
  assert.equal(r.found, true);
  assert.deepEqual(r.value, { states: {}, tokens: { accessToken: "old", refreshToken: "or", expiresAt: NOW + 9e6 } });
  // The adopted legacy value persists under the new single "state" key.
  assert.deepEqual(await kv.write({ ...r.value, states: { st: NOW + 60_000 } }, r.etag), { ok: true });
  assert.deepEqual(backing.get("state"), { states: { st: NOW + 60_000 }, tokens: { accessToken: "old", refreshToken: "or", expiresAt: NOW + 9e6 } });
});

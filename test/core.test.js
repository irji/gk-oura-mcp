import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/core.js";

const fakeStore = (overrides = {}) => {
  const calls = { saveState: [], saveTokens: [] };
  return {
    calls,
    saveState: async (s) => {
      calls.saveState.push(s);
    },
    consumeState: overrides.consumeState ?? (async () => true),
    saveTokens: async (t) => {
      calls.saveTokens.push(t);
    },
    isConnected: async () => true,
    accessToken: overrides.accessToken ?? (async () => "tok"),
  };
};

const fetchJson = (body) => async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body });

test("health returns ok", async () => {
  const res = await handleRequest(new Request("https://x.example.com/health"), {}, fakeStore());
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
});

test("unknown path 404", async () => {
  const res = await handleRequest(new Request("https://x.example.com/nope"), { MCP_SECRET: "s3cret" }, fakeStore());
  assert.equal(res.status, 404);
});

test("wrong secret 404", async () => {
  const res = await handleRequest(new Request("https://x.example.com/bad/mcp", { method: "POST" }), { MCP_SECRET: "s3cret" }, fakeStore());
  assert.equal(res.status, 404);
});

test("mcp dispatches ping and never touches the token store", async () => {
  const store = fakeStore();
  const res = await handleRequest(
    new Request("https://x.example.com/s3cret/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
    { MCP_SECRET: "s3cret" },
    store,
  );
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.id, 1);
  assert.deepEqual(out.result, {});
  assert.equal(store.calls.saveState.length, 0);
  assert.equal(store.calls.saveTokens.length, 0);
});

test("mcp dispatches tools/list with tool definitions", async () => {
  const res = await handleRequest(
    new Request("https://x.example.com/s3cret/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }),
    { MCP_SECRET: "s3cret" },
    fakeStore(),
  );
  const out = await res.json();
  assert.ok(out.result.tools.length >= 5);
  assert.ok(out.result.tools.every((t) => t.annotations?.readOnlyHint === true));
});

test("login redirects to oura authorize with redirect_uri", async () => {
  const store = fakeStore();
  const res = await handleRequest(new Request("https://gw.example.com/s3cret/login"), { MCP_SECRET: "s3cret", OURA_CLIENT_ID: "cid" }, store);
  assert.equal(res.status, 302);
  const loc = res.headers.get("location");
  assert.ok(loc.startsWith("https://cloud.ouraring.com/oauth/authorize"));
  assert.ok(loc.includes("redirect_uri=https%3A%2F%2Fgw.example.com%2Fcallback"));
  assert.equal(store.calls.saveState.length, 1);
});

test("callback exchanges code and saves tokens", async () => {
  const before = Date.now();
  const store = fakeStore({ consumeState: async () => true });
  const res = await handleRequest(
    new Request("https://gw.example.com/callback?code=c&state=st"),
    { OURA_CLIENT_ID: "cid", OURA_CLIENT_SECRET: "csecret" },
    store,
    fetchJson({ access_token: "a", refresh_token: "r", expires_in: 86400 }),
  );
  assert.equal(res.status, 200);
  assert.equal(store.calls.saveTokens.length, 1);
  const t = store.calls.saveTokens[0];
  assert.equal(t.accessToken, "a");
  assert.equal(t.refreshToken, "r");
  assert.ok(t.expiresAt >= before + 86_400_000);
});

test("callback rejects consumed state", async () => {
  const res = await handleRequest(
    new Request("https://gw.example.com/callback?code=c&state=st"),
    { OURA_CLIENT_ID: "cid", OURA_CLIENT_SECRET: "csecret" },
    fakeStore({ consumeState: async () => false }),
    fetchJson({}),
  );
  assert.equal(res.status, 400);
});

test("batch requests answer as an array and notifications yield 202", async () => {
  const res = await handleRequest(
    new Request("https://x.example.com/s3cret/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([{ jsonrpc: "2.0", method: "ping" }, { jsonrpc: "2.0", id: 3, method: "ping" }]),
    }),
    { MCP_SECRET: "s3cret" },
    fakeStore(),
  );
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out, [{ jsonrpc: "2.0", id: 3, result: {} }]);
});

test("notification-only batch yields 202 with empty body", async () => {
  const res = await handleRequest(
    new Request("https://x.example.com/s3cret/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([{ jsonrpc: "2.0", method: "ping" }]),
    }),
    { MCP_SECRET: "s3cret" },
    fakeStore(),
  );
  assert.equal(res.status, 202);
  assert.equal(await res.text(), "");
});

test("parse error yields 400 rpc error", async () => {
  const res = await handleRequest(
    new Request("https://x.example.com/s3cret/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "not json" }),
    { MCP_SECRET: "s3cret" },
    fakeStore(),
  );
  assert.equal(res.status, 400);
  const out = await res.json();
  assert.equal(out.error.code, -32700);
});

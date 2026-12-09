import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeReqToRequest, applyResponseToNodeRes, gcpHandler } from "../src/gcp.js";

const fakeReq = ({ method = "GET", url = "/", headers = {}, chunks = [] }) => ({
  method,
  url,
  headers,
  async *[Symbol.asyncIterator]() {
    for (const c of chunks) yield Buffer.isBuffer(c) ? c : Buffer.from(c);
  },
});

const fakeRes = () => {
  const res = {
    statusCode: undefined,
    headers: {},
    body: "",
    ended: false,
    setHeader(k, v) {
      res.headers[k.toLowerCase()] = v;
    },
    write(chunk) {
      res.body += chunk;
    },
    end(chunk) {
      if (chunk) res.body += chunk;
      res.ended = true;
    },
  };
  return res;
};

const withEnv = (vars, fn) => async () => {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    process.env[k] = vars[k];
  }
  try {
    await fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
};

test("converts req with forwarded host", async () => {
  const req = fakeReq({
    method: "POST",
    url: "/s3cret/mcp",
    headers: { host: "internal", "x-forwarded-host": "fn.example.com", "x-forwarded-proto": "https", "content-type": "application/json" },
    chunks: ['{"jsonrpc":"2.0","id":1,"method":"ping"}'],
  });
  const webReq = await nodeReqToRequest(req);
  assert.equal(webReq.url, "https://fn.example.com/s3cret/mcp");
  assert.equal(webReq.method, "POST");
  assert.equal(await webReq.text(), '{"jsonrpc":"2.0","id":1,"method":"ping"}');
});

test(
  "mcp ping returns 200 end-to-end",
  withEnv({ MCP_SECRET: "s3cret", GCS_BUCKET: "b" }, async () => {
    const req = fakeReq({
      method: "POST",
      url: "/s3cret/mcp",
      headers: { host: "fn.example.com", "content-type": "application/json" },
      chunks: ['{"jsonrpc":"2.0","id":1,"method":"ping"}'],
    });
    const res = fakeRes();
    await gcpHandler(req, res);
    assert.equal(res.statusCode, 200);
    const rpc = JSON.parse(res.body);
    assert.equal(rpc.id, 1);
    assert.deepEqual(rpc.result, {});
  }),
);

test("applyResponseToNodeRes sets status headers body", async () => {
  const res = fakeRes();
  await applyResponseToNodeRes(res, Response.json({ ok: true }, { status: 201, headers: { "x-test": "1" } }));
  assert.equal(res.statusCode, 201);
  assert.equal(res.headers["x-test"], "1");
  assert.equal(res.body, '{"ok":true}');
  assert.equal(res.ended, true);
});

test("applyResponseToNodeRes leaves 202 without body", async () => {
  const res = fakeRes();
  await applyResponseToNodeRes(res, new Response(null, { status: 202 }));
  assert.equal(res.statusCode, 202);
  assert.equal(res.body, "");
  assert.equal(res.ended, true);
});

test(
  "missing GCS_BUCKET yields 500 with setup hint",
  withEnv({ MCP_SECRET: "s3cret" }, async () => {
    const req = fakeReq({ method: "GET", url: "/s3cret/login", headers: { host: "fn.example.com" } });
    const res = fakeRes();
    await gcpHandler(req, res);
    assert.equal(res.statusCode, 500);
    assert.match(res.body, /GCS_BUCKET/);
  }),
);

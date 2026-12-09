import { test } from "node:test";
import assert from "node:assert/strict";
import { ycEventToRequest, responseToProxy, handler } from "../src/yc.js";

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

test("event with url builds Request", async () => {
  const req = ycEventToRequest({
    httpMethod: "POST",
    url: "/s3cret/mcp",
    headers: { Host: "gw.example.net", "content-type": "application/json" },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    isBase64Encoded: false,
    queryStringParameters: {},
  });
  assert.equal(req.method, "POST");
  assert.equal(req.url, "https://gw.example.net/s3cret/mcp");
  assert.equal(await req.text(), '{"jsonrpc":"2.0","id":1,"method":"ping"}');
});

test("event without url falls back to op query param", () => {
  const req = ycEventToRequest({ httpMethod: "GET", headers: { Host: "h" }, queryStringParameters: { op: "mcp" } });
  assert.equal(new URL(req.url).pathname, "/mcp");
  const bare = ycEventToRequest({ httpMethod: "GET", headers: { Host: "h" }, queryStringParameters: {} });
  assert.equal(new URL(bare.url).pathname, "/");
});

test("greedy pathParams used when url absent", () => {
  const req = ycEventToRequest({ httpMethod: "GET", headers: { Host: "h" }, pathParams: { proxy: "s3cret/login" } });
  assert.equal(req.url, "https://h/s3cret/login");
});

test("base64 body decoded", async () => {
  const req = ycEventToRequest({ httpMethod: "POST", url: "/s3cret/mcp", headers: { Host: "h" }, body: Buffer.from("ping").toString("base64"), isBase64Encoded: true });
  assert.equal(await req.text(), "ping");
});

test("query rebuilt from multiValueQueryStringParameters", () => {
  const req = ycEventToRequest({ httpMethod: "GET", url: "/callback", headers: { Host: "h" }, multiValueQueryStringParameters: { code: ["c"], state: ["st"] } });
  assert.equal(req.url, "https://h/callback?code=c&state=st");
});

test("responseToProxy serializes json and flat headers", async () => {
  const proxy = await responseToProxy(Response.json({ x: 1 }, { status: 200, headers: { "content-type": "application/json" } }));
  assert.deepEqual(proxy, { statusCode: 200, headers: { "content-type": "application/json" }, body: '{"x":1}', isBase64Encoded: false });
});

test("responseToProxy omits body for 202", async () => {
  const proxy = await responseToProxy(new Response(null, { status: 202 }));
  assert.equal(proxy.statusCode, 202);
  assert.equal(proxy.body, undefined);
  assert.equal(proxy.isBase64Encoded, false);
});

test("responseToProxy keeps redirect location", async () => {
  const proxy = await responseToProxy(Response.redirect("https://cloud.ouraring.com/oauth/authorize?x=1", 302));
  assert.equal(proxy.statusCode, 302);
  assert.match(proxy.headers.location, /^https:\/\/cloud\.ouraring\.com\/oauth\/authorize\?x=1$/);
});

test("handler returns 404 for unknown op", async () => {
  const out = await handler({ httpMethod: "GET", headers: { Host: "h" }, queryStringParameters: {} }, { token: "iam" });
  assert.equal(out.statusCode, 404);
});

test(
  "handler wires store: mcp ping returns 200",
  withEnv({ MCP_SECRET: "s3cret", STATE_BUCKET: "b" }, async () => {
    const out = await handler(
      {
        httpMethod: "POST",
        url: "/s3cret/mcp",
        headers: { Host: "gw.example.net", "content-type": "application/json" },
        body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
        isBase64Encoded: false,
      },
      { token: "iam" },
    );
    assert.equal(out.statusCode, 200);
    const rpc = JSON.parse(out.body);
    assert.equal(rpc.id, 1);
    assert.deepEqual(rpc.result, {});
  }),
);

test(
  "handler surfaces setup errors when the store is used without config",
  withEnv({ MCP_SECRET: "s3cret" }, async () => {
    const out = await handler({ httpMethod: "GET", url: "/s3cret/login", headers: { Host: "gw.example.net" } }, { token: "iam" });
    assert.equal(out.statusCode, 500);
    assert.match(out.body, /STATE_BUCKET/);
  }),
);

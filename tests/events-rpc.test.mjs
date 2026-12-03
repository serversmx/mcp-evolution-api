import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { test } from "node:test";
import { EvolutionClient } from "../dist/client.js";
import { buildRegistry } from "../dist/registry.js";
import { listRegisteredTools } from "../dist/server.js";
import { createMcp2Handler } from "../dist/events/rpc.js";

const version = "2026-07-28";
const config = {
  baseUrl: "https://evolution.test", apiKey: "test-key", defaultInstance: "main",
  timeoutMs: 1000, maxMessageBytes: 65536, maxResultBytes: 4096,
};
const principal = { subject: "owner", issuer: "https://issuer.test", expiresAt: Date.now() + 3600000 };
const auth = { token: "verified-by-parent-middleware", clientId: "test", scopes: ["mcp:access"],
  expiresAt: principal.expiresAt / 1000, extra: { sub: principal.subject } };
const descriptor = { name: "message.received", delivery: ["webhook"],
  inputSchema: { type: "object" }, payloadSchema: { type: "object" } };

function setup(t, overrides = {}) {
  const registry = buildRegistry(config);
  const calls = [];
  const events = {
    list: () => ({ events: [descriptor] }),
    subscribe: (owner, params) => {
      calls.push({ method: "subscribe", owner, params });
      return { id: "sub_test", refreshBefore: new Date(principal.expiresAt).toISOString(), cursor: null, truncated: false };
    },
    unsubscribe: (owner, params) => { calls.push({ method: "unsubscribe", owner, params }); return {}; },
  };
  const handler = createMcp2Handler({ config, registry, client: new EvolutionClient(config), events,
    principalForAuth: (info) => info.extra?.sub === principal.subject ? principal : undefined, ...overrides });
  t.after(() => handler.close());
  return { handler, calls, registry, events };
}

function request(method, params = {}, { headers = {}, meta, id = 1 } = {}) {
  const body = { jsonrpc: "2.0", id, method, params: { ...params, _meta: meta ?? {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientCapabilities": {},
  } } };
  const allHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": version, "Mcp-Method": method,
    ...(method === "tools/call" ? { "Mcp-Name": params.name } : {}), ...headers };
  for (const [key, value] of Object.entries(allHeaders)) if (value === null) delete allHeaders[key];
  return new Request("https://mcp.test/mcp", { method: "POST", headers: allHeaders, body: JSON.stringify(body) });
}

async function result(response) {
  const text = await response.text();
  if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
    const messages = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
    return messages.findLast((item) => item.id !== undefined);
  }
  return JSON.parse(text);
}

async function rpc(handler, method, params, options) {
  const response = await handler.fetch(request(method, params, options), { authInfo: auth });
  return { status: response.status, body: await result(response) };
}

test("official MCP2 discovery and catalog preserve the existing tool descriptors", async (t) => {
  const { handler, registry } = setup(t);
  const discover = await rpc(handler, "server/discover");
  assert.equal(discover.status, 200);
  assert.equal(discover.body.result.resultType, "complete");
  assert.deepEqual(discover.body.result.supportedVersions, [version]);
  assert.deepEqual(discover.body.result.capabilities, { tools: {}, events: {} });
  assert.equal(discover.body.result._meta["io.modelcontextprotocol/serverInfo"].name, "evolution-api-mcp");
  const listed = await rpc(handler, "tools/list");
  assert.equal(listed.body.result.resultType, "complete");
  assert.deepEqual(listed.body.result.tools, listRegisteredTools(registry));
});

test("SDK2 owns header consistency, required metadata and unsupported versions", async (t) => {
  const { handler } = setup(t);
  const cases = [
    [{ headers: { "Mcp-Method": null } }, -32020],
    [{ headers: { "MCP-Protocol-Version": null } }, -32020],
    [{ headers: { "Mcp-Method": "tools/call" } }, -32020],
    [{ headers: { "MCP-Protocol-Version": "2025-11-25" } }, -32020],
    [{ meta: { "io.modelcontextprotocol/protocolVersion": version } }, -32602],
    [{ meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01", "io.modelcontextprotocol/clientCapabilities": {} },
      headers: { "MCP-Protocol-Version": "2099-01-01" } }, -32022],
  ];
  for (const [options, code] of cases) {
    const response = await rpc(handler, "server/discover", {}, options);
    assert.equal(response.status, 400, JSON.stringify(options));
    assert.equal(response.body.error.code, code, JSON.stringify(options));
  }
  const mismatch = await rpc(handler, "tools/call", { name: "evolution_label_find", arguments: {} },
    { headers: { "Mcp-Name": "another_tool" } });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.error.code, -32020);
  const unknown = await rpc(handler, "does/not-exist");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, -32601);
});

test("Events handlers receive trusted principal and validated params without protocol metadata", async (t) => {
  const { handler, calls } = setup(t);
  const listed = await rpc(handler, "events/list");
  assert.equal(listed.body.result.resultType, "complete");
  assert.deepEqual(listed.body.result.events, [descriptor]);
  const params = { name: "message.received", arguments: { instance: "main" },
    delivery: { mode: "webhook", url: "https://callback.test/events", secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` },
    cursor: null, ttlMs: 60000 };
  const subscribed = await rpc(handler, "events/subscribe", params);
  assert.equal(subscribed.body.result.resultType, "complete");
  assert.equal(subscribed.body.result.id, "sub_test");
  assert.deepEqual(calls[0], { method: "subscribe", owner: principal, params });
  const unsubscribe = { name: params.name, arguments: params.arguments,
    delivery: { mode: "webhook", url: params.delivery.url } };
  const removed = await rpc(handler, "events/unsubscribe", unsubscribe);
  assert.equal(removed.body.result.resultType, "complete");
  assert.deepEqual(calls[1], { method: "unsubscribe", owner: principal, params: unsubscribe });
});

test("invalid event arguments and cursors never reach the event manager", async (t) => {
  const { handler, calls } = setup(t);
  const invalid = await rpc(handler, "events/subscribe", { name: "message.received", arguments: {},
    delivery: { mode: "poll", url: "https://callback.test", secret: "x" } });
  assert.equal(invalid.body.error.code, -32602);
  const cursor = await rpc(handler, "events/list", { cursor: "not-issued" });
  assert.equal(cursor.body.error.code, -32602);
  assert.equal(calls.length, 0);
});

test("Events are unadvertised and unavailable when disabled or the principal has no event policy", async (t) => {
  for (const events of [undefined, { list: () => ({ events: [] }) }]) {
    const { handler } = setup(t, { events });
    const discovery = await rpc(handler, "server/discover");
    assert.deepEqual(discovery.body.result.capabilities, { tools: {} });
    const response = await rpc(handler, "events/list");
    assert.equal(response.body.error.code, -32601);
  }
});

test("authenticated owners can unsubscribe after their last event grant is revoked", async (t) => {
  const { handler, events, calls } = setup(t);
  events.list = () => ({ events: [] });
  const params = { name: "message.received", arguments: { instance: "main" },
    delivery: { mode: "webhook", url: "https://callback.test/events" } };
  const discovery = await rpc(handler, "server/discover");
  assert.deepEqual(discovery.body.result.capabilities, { tools: {} });
  const unsubscribed = await rpc(handler, "events/unsubscribe", params);
  assert.equal(unsubscribed.status, 200);
  assert.equal(unsubscribed.body.result.resultType, "complete");
  assert.deepEqual(calls, [{ method: "unsubscribe", owner: principal, params }]);
  const subscribed = await rpc(handler, "events/subscribe", params);
  assert.equal(subscribed.body.error.code, -32601);

  const disabled = setup(t, { events: undefined }).handler;
  assert.equal((await rpc(disabled, "events/unsubscribe", params)).body.error.code, -32601);
  const unauthorized = await handler.fetch(request("events/unsubscribe", params));
  assert.equal(unauthorized.status, 401);
  assert.equal(calls.length, 1);
});

test("missing, foreign or expired authentication cannot reach discovery, tools or Events", async (t) => {
  for (const options of [undefined, { authInfo: { ...auth, extra: { sub: "foreign" } } }]) {
    const { handler, calls } = setup(t);
    for (const method of ["server/discover", "tools/list", "events/subscribe"]) {
      const response = await handler.fetch(request(method), options);
      assert.equal(response.status, 401);
      assert.equal(calls.length, 0);
    }
  }
  const { handler } = setup(t, { principalForAuth: () => ({ ...principal, expiresAt: Date.now() - 1 }) });
  assert.equal((await handler.fetch(request("server/discover"), { authInfo: auth })).status, 401);
});

test("tool execution uses shared validation, authorization and size limits on MCP2", async (t) => {
  const upstream = [];
  t.mock.method(globalThis, "fetch", async (...args) => { upstream.push(args); return new Response('[{"id":"one"}]'); });
  const { handler } = setup(t);
  const call = await rpc(handler, "tools/call", { name: "evolution_label_find", arguments: {} });
  assert.equal(call.body.result.resultType, "complete");
  assert.equal(call.body.result.content[0].text, '[{"id":"one"}]');
  assert.equal(upstream.length, 1);
  const unknown = await rpc(handler, "tools/call", { name: "unknown", arguments: {} });
  assert.equal(unknown.body.error.code, -32602);
  const denied = setup(t, { authorizeTool: () => { throw new Error("Instance not authorized"); } }).handler;
  const rejected = await rpc(denied, "tools/call", { name: "evolution_label_find", arguments: {} });
  assert.equal(rejected.body.result.isError, true);
  assert.match(rejected.body.result.content[0].text, /not authorized/);
  assert.equal(upstream.length, 1);
  const small = setup(t, { config: { ...config, maxResultBytes: 1 } }).handler;
  const oversized = await rpc(small, "tools/call", { name: "evolution_label_find", arguments: {} });
  assert.equal(oversized.body.result.isError, true);
  assert.match(oversized.body.result.content[0].text, /Result too large/);
});

test("known callback errors stay categorized and unexpected errors do not leak internals", async (t) => {
  const { handler, events } = setup(t);
  events.subscribe = () => { const error = new Error("CallbackEndpointError"); error.code = -32015;
    error.data = { reason: "challenge_failed" }; throw error; };
  const params = { name: "message.received", arguments: {},
    delivery: { mode: "webhook", url: "https://callback.test", secret: "placeholder" } };
  const known = await rpc(handler, "events/subscribe", params);
  assert.deepEqual(known.body.error, { code: -32015, message: "CallbackEndpointError", data: { reason: "challenge_failed" } });
  events.subscribe = () => { throw new Error("internal secret should not escape"); };
  const hidden = await rpc(handler, "events/subscribe", params);
  assert.equal(hidden.body.error.code, -32603);
  assert.doesNotMatch(JSON.stringify(hidden.body), /secret/);
});

test("official legacy fallback still initializes and lists the unchanged tools", async (t) => {
  const { handler, registry } = setup(t);
  const legacy = async (method, params) => {
    const response = await handler.fetch(new Request("https://mcp.test/mcp", { method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), { authInfo: auth });
    assert.equal(response.status, 200);
    return result(response);
  };
  const initialized = await legacy("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "legacy", version: "1" } });
  assert.equal(initialized.result.protocolVersion, "2025-11-25");
  assert.deepEqual(initialized.result.capabilities, { tools: {} });
  const listed = await legacy("tools/list", {});
  assert.deepEqual(listed.result.tools, listRegisteredTools(registry));
  assert.equal(listed.result.resultType, undefined);
});

test("Node adapter forwards verified req.auth and respects request size bounds", async (t) => {
  const { handler } = setup(t);
  const web = request("server/discover");
  const req = Readable.from([await web.text()]);
  Object.assign(req, { method: "POST", url: "/mcp", headers: { ...Object.fromEntries(web.headers), host: "mcp.test" }, auth });
  const response = new EventEmitter();
  let status; let text = "";
  response.writeHead = (code) => { status = code; };
  response.write = (chunk) => { text += Buffer.from(chunk).toString(); return true; };
  response.end = (chunk) => { if (chunk) text += Buffer.from(chunk).toString(); };
  await handler.handle(req, response);
  assert.equal(status, 200);
  assert.equal(JSON.parse(text).result.resultType, "complete");
  const bounded = setup(t, { config: { ...config, maxMessageBytes: 100 } }).handler;
  const tooLarge = await bounded.fetch(request("server/discover", { padding: "x".repeat(1000) }), { authInfo: auth });
  assert.equal(tooLarge.status, 413);
});

test("events/* outcomes are logged once, by code, without identifiers", async (t) => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.join(" ")); };
  t.after(() => { console.error = original; });
  const { handler } = setup(t);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const url = "https://callback.example.test/private-path";
  await rpc(handler, "events/list");
  await rpc(handler, "events/unsubscribe", { name: "message.received", arguments: {}, delivery: { mode: "webhook", url } });
  // Rejected by the wire schema, before any handler runs: the case worth detecting.
  const bad = await rpc(handler, "events/subscribe", { name: "message.received", arguments: {},
    delivery: { mode: "poll", url, secret: "synthetic-secret" }, unknownField: true });
  assert.equal(bad.body.error.code, -32602);
  const badCursor = await rpc(handler, "events/list", { cursor: "not-issued" });
  assert.equal(badCursor.body.error.code, -32602);
  await settle();
  assert.deepEqual(lines.map((l) => l.replace(/^\[[^\]]+\] /, "")),
    ["events/list ok", "events/unsubscribe ok", "events/subscribe error -32602", "events/list error -32602"]);
  for (const line of lines) for (const value of ["synthetic-secret", "callback.example.test", "owner"]) assert.ok(!line.includes(value));
});

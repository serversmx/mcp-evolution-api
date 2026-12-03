// Process-level tests: only loopback listeners, a fake OAuth issuer and synthetic
// Evolution envelopes. No callback subscriptions or external services are used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, writeFile, chmod, rm, stat } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { loadConfig } from "../dist/config.js";
import { buildRegistry } from "../dist/registry.js";
import { listRegisteredTools } from "../dist/server.js";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const version = "2026-07-28";
const evolutionEnv = { EVOLUTION_BASE_URL: "http://127.0.0.1:9", EVOLUTION_API_KEY: "unused-test-key",
  EVOLUTION_DEFAULT_INSTANCE: "main", EVOLUTION_TOOLS: "chat,label" };
const expectedTools = listRegisteredTools(buildRegistry(loadConfig(evolutionEnv)));
const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
});
const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
async function freePort() {
  const server = createServer(); await listen(server); const port = server.address().port; await close(server); return port;
}

function spawnEntry(env) {
  const child = spawn(process.execPath, [entry], {
    env: { PATH: process.env.PATH, ...evolutionEnv, MCP_TRANSPORT: "http", MCP_HOST: "127.0.0.1",
      MCP_SHUTDOWN_TIMEOUT_MS: "1000", ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  const proc = { child, stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => { proc.stdout += chunk; });
  child.stderr.on("data", (chunk) => { proc.stderr += chunk; });
  proc.exited = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  return proc;
}

async function start(env) {
  const proc = spawnEntry(env);
  try {
    await new Promise((resolve, reject) => {
      const ready = () => { if (/ready \(http\)/.test(proc.stderr)) finish(); };
      const finish = (error) => {
        clearTimeout(timer); proc.child.stderr.off("data", ready); error ? reject(error) : resolve();
      };
      const timer = setTimeout(() => finish(new Error("HTTP fixture failed to start")), 10000);
      proc.child.stderr.on("data", ready);
      proc.exited.then(({ code }) => finish(new Error(`HTTP fixture exited ${code}: ${proc.stderr}`)));
      ready();
    });
    return proc;
  } catch (error) { proc.child.kill("SIGTERM"); await proc.exited; throw error; }
}

async function stop(proc) {
  if (!proc) return;
  proc.child.kill("SIGTERM");
  return proc.exited;
}

async function fakeIdp() {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...await exportJWK(publicKey), kid: "events-test", alg: "ES256", use: "sig" };
  const server = createServer((req, res) => {
    res.writeHead(req.url === "/jwks" ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/jwks" ? { keys: [jwk] } : { error: "not_found" }));
  });
  await listen(server);
  const issuer = `http://127.0.0.1:${server.address().port}`;
  const tokens = [];
  return { issuer, close: () => close(server), tokens,
    sign: async (audience, { sub = "owner", scope = "mcp:access", key = privateKey, exp = "5m" } = {}) => {
      const token = await new SignJWT({ sub, scope, client_id: "events-test" })
        .setProtectedHeader({ alg: "ES256", kid: "events-test" }).setIssuer(issuer)
        .setAudience(audience).setIssuedAt().setExpirationTime(exp).sign(key);
      tokens.push(token); return token;
    } };
}

function body(method, params = {}, modern = true) {
  return { jsonrpc: "2.0", id: 1, method, params: { ...params, ...(modern ? { _meta: {
    "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {},
  } } : {}) } };
}

async function post(url, token, method, params = {}, { modern = true, headers = {} } = {}) {
  const response = await fetch(url, { method: "POST", headers: {
    "content-type": "application/json", accept: "application/json, text/event-stream",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    "MCP-Protocol-Version": modern ? version : "2025-11-25",
    ...(modern ? { "Mcp-Method": method, ...(method === "tools/call" ? { "Mcp-Name": params.name } : {}) } : {}),
    ...headers,
  }, body: JSON.stringify(body(method, params, modern)) });
  const text = await response.text();
  const parsed = response.headers.get("content-type")?.startsWith("text/event-stream")
    ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6))).findLast((item) => item.id !== undefined)
    : JSON.parse(text);
  return { status: response.status, headers: response.headers, body: parsed, text };
}

function rawHost(port, headers, payload) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, path: "/mcp", method: "POST", headers }, (res) => {
      let text = ""; res.setEncoding("utf8"); res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject); req.end(JSON.stringify(payload));
  });
}

describe("MCP Events process HTTP OAuth boundary", { timeout: 30000 }, () => {
  let dir, database, policyFile, secretsFile, idp, port, url, proc, token, env;
  const secret = randomBytes(32).toString("base64url");
  const otherSecret = randomBytes(32).toString("base64url");
  const policy = { principals: { owner: { enabled: true, toolInstances: ["main", "business"], eventInstances: ["main"] },
    "policy-disabled": { enabled: false, toolInstances: ["main"], eventInstances: ["main"] } } };
  const readSeen = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try { return db.prepare("SELECT event_id FROM seen ORDER BY event_id").all().map((row) => row.event_id); }
    finally { db.close(); }
  };
  const ingest = async (instance, value, { authorization = `Bearer ${secret}`, type = "application/json", raw = false } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/webhooks/evolution/${instance}`, {
      method: "POST", headers: { "content-type": type, ...(authorization ? { authorization } : {}) },
      body: raw ? value : JSON.stringify(value),
    });
    return { status: response.status, text: await response.text() };
  };
  const envelope = (id = "fixture-message", instance = "main") => ({
    event: "messages.upsert", instance, apikey: "SENSITIVE_ENVELOPE_MARKER",
    data: { key: { id, remoteJid: "fixture@s.whatsapp.net", fromMe: false },
      messageType: "conversation", messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: "Synthetic fixture, never delivered" } },
  });

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "evolution-events-http-")); await chmod(dir, 0o700);
    database = join(dir, "events.sqlite"); policyFile = join(dir, "policy.json"); secretsFile = join(dir, "webhooks.json");
    await writeFile(policyFile, JSON.stringify(policy), { mode: 0o600 });
    await writeFile(secretsFile, JSON.stringify({ instances: { main: secret, other: otherSecret } }), { mode: 0o600 });
    idp = await fakeIdp(); port = await freePort(); url = `http://127.0.0.1:${port}/mcp`;
    env = { MCP_PORT: String(port), MCP_PUBLIC_URL: url, MCP_AUTH_MODE: "oauth",
      MCP_OAUTH_ISSUER: idp.issuer, MCP_OAUTH_JWKS_URL: `${idp.issuer}/jwks`,
      MCP_OAUTH_REQUIRED_SCOPES: "mcp:access", MCP_OAUTH_ALLOWED_SUBJECTS: "owner,policy-disabled,no-policy",
      MCP_ALLOWED_ORIGINS: "https://chatgpt.com", MCP_EVENTS_ENABLED: "true",
      MCP_EVENTS_DATABASE: database, MCP_EVENTS_POLICY_FILE: policyFile, MCP_EVENTS_WEBHOOK_SECRETS_FILE: secretsFile };
    proc = await start(env); token = await idp.sign(url);
  });
  after(async () => {
    try {
      await stop(proc); await idp?.close();
      if (proc) for (const value of [secret, otherSecret, "SENSITIVE_ENVELOPE_MARKER", ...(idp?.tokens ?? [])]) {
        assert.ok(!`${proc.stdout}\n${proc.stderr}`.includes(value), "Sensitive fixture reached process logs");
      }
    } finally { if (dir) await rm(dir, { recursive: true, force: true }); }
  });

  test("MCP2 discovery advertises the actual event schema and private storage", async () => {
    const discover = await post(url, token, "server/discover");
    assert.equal(discover.status, 200); assert.equal(discover.body.result.resultType, "complete");
    assert.deepEqual(discover.body.result.supportedVersions, [version]);
    assert.deepEqual(discover.body.result.capabilities, { tools: {}, events: {} });
    const listed = await post(url, token, "events/list");
    assert.equal(listed.body.result.events.length, 1);
    assert.equal(listed.body.result.events[0].name, "whatsapp.message.received");
    assert.deepEqual(listed.body.result.events[0].delivery, ["webhook"]);
    assert.deepEqual(listed.body.result.events[0].inputSchema.properties.instances.items.enum, ["main"]);
    assert.equal(listed.body.result.events[0].inputSchema.properties.include_text.const, false);
    assert.equal(listed.body.result.events[0].payloadSchema.properties.text, undefined);
    assert.equal((await stat(database)).mode & 0o777, 0o600);
  });

  test("event account and metadata-only restrictions do not remove existing tool grants or change defaults", async () => {
    for (const args of [{}, { instance: "main" }, { instance: "business" }]) {
      const call = await post(url, token, "tools/call", { name: "evolution_label_find", arguments: args });
      assert.equal(call.body.result.isError, true);
      assert.doesNotMatch(call.body.result.content[0].text, /access denied/);
      assert.match(call.body.result.content[0].text, /fetch failed|bad port|ECONN|Network error/i);
    }
    for (const args of [{ instances: ["business"] }, { instances: ["main"], include_text: true },
      { instances: ["main"], chat_ids: ["120000000000000000@g.us"] }]) {
      const denied = await post(url, token, "events/subscribe", { name: "whatsapp.message.received", arguments: args,
        delivery: { mode: "webhook", url: "https://callback.example.com/events", secret: "whsec_" + Buffer.alloc(32, 9).toString("base64") } });
      assert.equal(denied.body.error.code, -32024);
    }
    await writeFile(policyFile, JSON.stringify({ principals: { owner: { enabled: true,
      toolInstances: ["main", "business"], eventInstances: [] } } }), { mode: 0o600 });
    try {
      const discover = await post(url, token, "server/discover");
      assert.equal(discover.body.result.capabilities.events, undefined);
      const call = await post(url, token, "tools/call", { name: "evolution_label_find", arguments: { instance: "business" } });
      assert.doesNotMatch(call.body.result.content[0].text, /access denied/);
    } finally { await writeFile(policyFile, JSON.stringify(policy), { mode: 0o600 }); }
  });

  test("MCP1 and MCP2 expose identical configured tool names, schemas and annotations", async () => {
    const modern = await post(url, token, "tools/list");
    const initialized = await post(url, token, "initialize", { protocolVersion: "2025-11-25", capabilities: {},
      clientInfo: { name: "legacy-test", version: "1" } }, { modern: false });
    assert.equal(initialized.status, 200); assert.equal(initialized.body.result.protocolVersion, "2025-11-25");
    const legacy = await post(url, token, "tools/list", {}, { modern: false });
    assert.deepEqual(modern.body.result.tools, expectedTools);
    assert.deepEqual(legacy.body.result.tools, expectedTools);
    assert.equal(legacy.body.result.resultType, undefined);
  });

  test("existing OAuth guard rejects absent and invalid JWTs before MCP2", async () => {
    const noAuth = await post(url, undefined, "server/discover");
    assert.equal(noAuth.status, 401); assert.match(noAuth.headers.get("www-authenticate"), /resource_metadata=/);
    const invalid = await post(url, "not-a-jwt", "events/list"); assert.equal(invalid.status, 401);
    const { privateKey } = await generateKeyPair("ES256");
    const foreign = await post(url, await idp.sign(url, { key: privateKey }), "server/discover");
    assert.equal(foreign.status, 401);
    const expired = await post(url, await idp.sign(url, { exp: Math.floor(Date.now() / 1000) - 120 }), "server/discover");
    assert.equal(expired.status, 401);
  });

  test("Events honors the token's actual expiry despite OAuth verification clock tolerance", async () => {
    const expired = await idp.sign(url, { exp: Math.floor(Date.now() / 1000) - 1 });
    for (const method of ["server/discover", "events/list", "events/unsubscribe"]) {
      const response = await fetch(url, { method: "POST", headers: {
        authorization: `Bearer ${expired}`, "content-type": "application/json",
        accept: "application/json, text/event-stream", "MCP-Protocol-Version": version, "Mcp-Method": method,
      }, body: JSON.stringify(body(method)) });
      assert.equal(response.status, 401);
      assert.equal((await response.text()).includes(expired), false);
    }
  });

  test("wrong scope or allowed-subject mismatch cannot list Events", async () => {
    const scope = await post(url, await idp.sign(url, { scope: "unrelated" }), "events/list");
    assert.equal(scope.status, 403); assert.match(scope.headers.get("www-authenticate"), /insufficient_scope/);
    const subject = await post(url, await idp.sign(url, { sub: "stranger" }), "events/list");
    assert.equal(subject.status, 403); assert.equal(subject.headers.get("www-authenticate"), null);
  });

  test("Host and Origin checks remain ahead of the SDK2 entry", async () => {
    const origin = await post(url, token, "server/discover", {}, { headers: { Origin: "https://untrusted.test" } });
    assert.equal(origin.status, 403);
    const host = await rawHost(port, { Host: "untrusted.test", "content-type": "application/json",
      accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body("server/discover"));
    assert.equal(host.status, 403);
    assert.equal((await post(url, token, "server/discover", {}, { headers: { Origin: "https://chatgpt.com" } })).status, 200);
  });

  test("valid OAuth accounts without an enabled event policy get no Events capability", async () => {
    for (const sub of ["policy-disabled", "no-policy"]) {
      const scopedToken = await idp.sign(url, { sub });
      const discover = await post(url, scopedToken, "server/discover");
      assert.equal(discover.status, 200); assert.equal(discover.body.result.capabilities.events, undefined);
      const list = await post(url, scopedToken, "events/list");
      assert.equal(list.body.error.code, -32601);
    }
  });

  test("policy changes revoke event discovery and tool access without restarting", async () => {
    await writeFile(policyFile, JSON.stringify({ principals: { owner: { enabled: false, toolInstances: ["main"], eventInstances: ["main"] } } }), { mode: 0o600 });
    try {
      const discover = await post(url, token, "server/discover");
      assert.equal(discover.body.result.capabilities.events, undefined);
      const call = await post(url, token, "tools/call", { name: "evolution_label_find", arguments: { instance: "main" } });
      assert.equal(call.body.result.isError, true); assert.match(call.body.result.content[0].text, /access denied/);
      assert.doesNotMatch(call.body.result.content[0].text, /fetch failed|bad port|ECONN/);
      const removed = await post(url, token, "events/unsubscribe", { name: "whatsapp.message.received",
        arguments: { instances: ["main"] }, delivery: { mode: "webhook", url: "https://callback.example.com/events" } });
      assert.equal(removed.status, 200); assert.equal(removed.body.result.resultType, "complete");
    } finally { await writeFile(policyFile, JSON.stringify(policy), { mode: 0o600 }); }
  });

  test("ingress requires the secret for the URL's instance, never an MCP token", async () => {
    const before = readSeen();
    for (const authorization of [undefined, "Bearer wrong-secret", `Bearer ${otherSecret}`, `Bearer ${token}`]) {
      const denied = await ingest("main", envelope("unauthorized"), { authorization: authorization ?? "" });
      assert.equal(denied.status, 401); assert.deepEqual(JSON.parse(denied.text), { error: "Unauthorized" });
    }
    assert.equal((await ingest("unknown", envelope("unknown"))).status, 401);
    assert.deepEqual(readSeen(), before);
  });

  test("spoofed body instance is ignored; valid synthetic envelopes persist only a dedup ID", async () => {
    const before = readSeen();
    assert.equal((await ingest("main", envelope("spoof", "other"))).status, 204);
    assert.deepEqual(readSeen(), before);
    const message = envelope("accepted-fixture");
    assert.equal((await ingest("main", message)).status, 204);
    assert.equal((await ingest("main", message)).status, 204);
    const hash = "evt_" + createHash("sha256").update(JSON.stringify(["main", "fixture@s.whatsapp.net", "accepted-fixture"])).digest("hex");
    assert.deepEqual(readSeen(), [...before, hash].sort());
  });

  test("ingress rejects malformed and oversized bodies without echoing envelope secrets", async () => {
    const malformed = await ingest("main", '{"apikey":"SENSITIVE_ENVELOPE_MARKER",', { raw: true });
    assert.equal(malformed.status, 400); assert.deepEqual(JSON.parse(malformed.text), { error: "Invalid request body" });
    const oversized = await ingest("main", { apikey: "SENSITIVE_ENVELOPE_MARKER", padding: "x".repeat(2 * 1024 * 1024) });
    assert.equal(oversized.status, 413); assert.deepEqual(JSON.parse(oversized.text), { error: "Invalid request body" });
    assert.equal((await ingest("main", "not json", { type: "text/plain", raw: true })).status, 415);
  });

  test("/health/events reports only counts and times, never identifiers, with no auth on any Host", async () => {
    const empty = await fetch(`http://127.0.0.1:${port}/health/events`);
    assert.equal(empty.status, 200);
    assert.equal(empty.headers.get("cache-control"), "no-store");
    assert.deepEqual(await empty.json(), { active: 0, nextExpiry: null, lastRenewalAgeSec: null });

    // Seed one row with a distinctive value in every column that could identify someone.
    const markers = { id: "health-marker-subscription-id", subject: "health-marker-subject",
      issuer: "https://health-marker-issuer.example.test/oidc", instance: "health-marker-instance",
      chat: "5215550000000@s.whatsapp.net", url: "https://health-marker-callback.example.test/hook",
      secret: "health-marker-secret-" + "x".repeat(24), revision: "22222222-2222-4222-8222-222222222222" };
    const savedAt = Date.now() - 90_000;
    const expiresAt = Date.now() + 600_000;
    const db = new DatabaseSync(database);
    try {
      db.prepare(`INSERT INTO subscriptions (id,subject,issuer,arguments_json,url,secret,created_at,expires_at,revision,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(markers.id, markers.subject, markers.issuer,
        JSON.stringify({ instances: [markers.instance], chat_ids: [markers.chat], include_text: false }),
        markers.url, markers.secret, savedAt - 60_000, expiresAt, markers.revision, savedAt);
    } finally { db.close(); }
    try {
      for (const host of [undefined, "health-monitor.internal:3000"]) {
        const response = await new Promise((resolve, reject) => {
          const req = httpRequest({ host: "127.0.0.1", port, path: "/health/events",
            headers: host ? { host } : {} }, (res) => {
            let text = ""; res.setEncoding("utf8"); res.on("data", (chunk) => { text += chunk; });
            res.on("end", () => resolve({ status: res.statusCode, text }));
          });
          req.on("error", reject); req.end();
        });
        assert.equal(response.status, 200);
        const body = JSON.parse(response.text);
        assert.deepEqual(Object.keys(body).sort(), ["active", "lastRenewalAgeSec", "nextExpiry"]);
        assert.equal(body.active, 1);
        assert.equal(body.nextExpiry, new Date(expiresAt).toISOString());
        assert.ok(body.lastRenewalAgeSec >= 89 && body.lastRenewalAgeSec < 600, `age ${body.lastRenewalAgeSec}`);
        for (const [name, value] of Object.entries(markers)) {
          assert.ok(!response.text.includes(value), `/health/events leaked the subscription ${name}`);
        }
        for (const part of ["health-marker", "5215550000000", "whatsapp", "example.test"]) {
          assert.ok(!response.text.includes(part), `/health/events leaked "${part}"`);
        }
      }
    } finally {
      const cleanup = new DatabaseSync(database);
      try { cleanup.prepare("DELETE FROM subscriptions WHERE id=?").run(markers.id); } finally { cleanup.close(); }
    }
  });

  test("disabled Events creates no storage and keeps the original MCP1 endpoint", async () => {
    const otherPort = await freePort(); const otherUrl = `http://127.0.0.1:${otherPort}/mcp`;
    const unusedDatabase = join(dir, "disabled.sqlite");
    const disabled = await start({ ...env, MCP_PORT: String(otherPort), MCP_PUBLIC_URL: otherUrl,
      MCP_EVENTS_ENABLED: "false", MCP_EVENTS_DATABASE: unusedDatabase });
    try {
      const otherToken = await idp.sign(otherUrl);
      const listed = await post(otherUrl, otherToken, "tools/list", {}, { modern: false });
      assert.equal(listed.status, 200); assert.deepEqual(listed.body.result.tools, expectedTools);
      const discover = await post(otherUrl, otherToken, "server/discover");
      assert.ok(discover.status >= 400 || !discover.body.result?.capabilities?.events);
      await assert.rejects(stat(unusedDatabase), { code: "ENOENT" });
      const ingress = await fetch(`http://127.0.0.1:${otherPort}/webhooks/evolution/main`, { method: "POST" });
      assert.equal(ingress.status, 404);
      const health = await fetch(`http://127.0.0.1:${otherPort}/health/events`);
      assert.equal(health.status, 404);
    } finally { await stop(disabled); }
  });

  test("enabling Events refuses non-OAuth HTTP configurations before creating storage", async () => {
    for (const mode of ["none", "bearer"]) {
      const unusedDatabase = join(dir, `forbidden-${mode}.sqlite`);
      const rejected = spawnEntry({ ...env, MCP_AUTH_MODE: mode, MCP_EVENTS_DATABASE: unusedDatabase,
        MCP_ALLOW_UNAUTHENTICATED: mode === "none" ? "true" : undefined,
        MCP_AUTH_TOKEN: mode === "bearer" ? otherSecret : undefined });
      const timer = setTimeout(() => rejected.child.kill("SIGKILL"), 5000);
      const exit = await rejected.exited.finally(() => clearTimeout(timer));
      assert.notEqual(exit.code, 0); assert.match(rejected.stderr, /MCP Events requires MCP_AUTH_MODE=oauth/);
      await assert.rejects(stat(unusedDatabase), { code: "ENOENT" });
    }
  });
});

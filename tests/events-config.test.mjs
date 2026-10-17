import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EventAccessPolicy, loadEventsConfig } from "../dist/events/config.js";

const safeError = "Events configuration file is unavailable or invalid";
const marker = "SYNTHETIC-PRIVATE-CONTENT-NOT-A-REAL-SECRET";
const secret = "synthetic-ingress-secret-" + "a".repeat(32);

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "mcp-events-config-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = {
    databasePath: join(directory, "events.sqlite"),
    policyFile: join(directory, "private-policy-fixture.json"),
    webhookSecretsFile: join(directory, "private-secret-fixture.json"),
    defaultTtlMs: 3_600_000,
    maxSubscriptions: 100,
    maxPendingDeliveries: 10_000,
  };
  const policy = {
    principals: {
      "synthetic-owner": {
        enabled: true,
        toolInstances: ["second-instance", "first-instance", "first-instance"],
        eventInstances: ["personal-instance", "personal-instance"],
      },
      "disabled-owner": { enabled: false, toolInstances: ["first-instance"], eventInstances: ["personal-instance"] },
    },
  };
  const secrets = { instances: { "first-instance": secret } };
  const write = (file, value) => writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  write(config.policyFile, policy);
  write(config.webhookSecretsFile, secrets);
  return { config, directory, policy, secrets, write };
}

function assertSanitized(operation, sensitiveValues) {
  assert.throws(operation, (error) => {
    assert.equal(error.constructor, Error);
    assert.equal(error.message, safeError);
    assert.equal(Object.hasOwn(error, "cause"), false, "the original exception must not survive as a cause");
    assert.equal(Object.hasOwn(error, "issues"), false, "Zod issues must not escape");
    for (const value of sensitiveValues) {
      assert.equal(String(error).includes(value), false);
      assert.equal(error.stack.includes(value), false);
    }
    return true;
  });
}

test("Events disabled is inert even when file paths are absent or invalid", () => {
  for (const value of [undefined, "", " ", "false", " FALSE "]) {
    assert.equal(loadEventsConfig({ MCP_EVENTS_ENABLED: value, MCP_EVENTS_POLICY_FILE: marker }), undefined);
  }
});

test("enablement is explicit and requires all absolute paths without echoing supplied values", (t) => {
  const { config } = fixture(t);
  const env = {
    MCP_EVENTS_ENABLED: "true",
    MCP_EVENTS_DATABASE: config.databasePath,
    MCP_EVENTS_POLICY_FILE: config.policyFile,
    MCP_EVENTS_WEBHOOK_SECRETS_FILE: config.webhookSecretsFile,
  };
  assert.deepEqual(loadEventsConfig(env), config);
  assert.deepEqual(loadEventsConfig({ ...env, MCP_EVENTS_ENABLED: " TRUE " }), config);
  for (const value of ["1", "yes", marker]) {
    assert.throws(() => loadEventsConfig({ ...env, MCP_EVENTS_ENABLED: value }), (error) => {
      assert.equal(error.message, "MCP_EVENTS_ENABLED must be true or false");
      assert.equal(error.message.includes(value), false);
      return true;
    });
  }
  for (const key of ["MCP_EVENTS_DATABASE", "MCP_EVENTS_POLICY_FILE", "MCP_EVENTS_WEBHOOK_SECRETS_FILE"]) {
    for (const value of [undefined, "", " ", marker]) {
      assert.throws(() => loadEventsConfig({ ...env, [key]: value }), (error) => {
        assert.equal(error.message, `${key} must be an absolute path`);
        assert.equal(error.message.includes(marker), false);
        return true;
      });
    }
  }
});

test("tool and event grants are separate, deduplicated and never imply each other", (t) => {
  const { config } = fixture(t);
  const access = new EventAccessPolicy(config);
  assert.deepEqual(access.toolInstancesFor("synthetic-owner"), ["first-instance", "second-instance"]);
  assert.deepEqual(access.instancesFor("synthetic-owner"), ["personal-instance"]);
  assert.equal(access.permitsTools("synthetic-owner", ["first-instance", "second-instance"]), true);
  assert.equal(access.permitsTools("synthetic-owner", ["first-instance", "other-instance"]), false);
  assert.equal(access.permitsTools("synthetic-owner", ["personal-instance"]), false);
  assert.equal(access.permits("synthetic-owner", ["personal-instance"]), true);
  assert.equal(access.permits("synthetic-owner", ["personal-instance", "other-instance"]), false);
  assert.equal(access.permits("synthetic-owner", ["first-instance"]), false);
  assert.equal(access.permitsTools("synthetic-owner", []), false);
  assert.equal(access.permits("synthetic-owner", []), false);
  for (const subject of ["unknown-owner", "disabled-owner", "__proto__", "constructor", "toString"]) {
    assert.deepEqual(access.toolInstancesFor(subject), []);
    assert.deepEqual(access.instancesFor(subject), []);
    assert.equal(access.permitsTools(subject, ["first-instance"]), false);
    assert.equal(access.permits(subject, ["personal-instance"]), false);
    assert.equal(access.eventSettingsFor(subject), undefined);
  }
  assert.equal(access.secretFor("first-instance"), secret);
  for (const name of ["unknown-instance", "__proto__", "constructor", "toString"]) {
    assert.equal(access.secretFor(name), undefined);
  }
});

test("malformed JSON in either private file cannot expose contents or paths in startup errors", (t) => {
  const { config, policy, secrets, write } = fixture(t);
  for (const file of [config.policyFile, config.webhookSecretsFile]) {
    for (const invalid of [marker, `{"${marker}":`, `{"instances":{"first-instance":"${marker}"},}`]) {
      write(config.policyFile, policy);
      write(config.webhookSecretsFile, secrets);
      write(file, invalid);
      assertSanitized(() => new EventAccessPolicy(config), [marker, file]);
    }
  }
});

test("schema errors cannot expose private property names or supplied secret values", (t) => {
  const { config, policy, secrets, write } = fixture(t);
  const invalidPolicy = { principals: { "synthetic-owner": {
    ...policy.principals["synthetic-owner"], [marker]: "unexpected private property",
  } } };
  write(config.policyFile, invalidPolicy);
  assertSanitized(() => new EventAccessPolicy(config), [marker, config.policyFile]);
  write(config.policyFile, policy);
  write(config.webhookSecretsFile, { ...secrets, [marker]: secret });
  assertSanitized(() => new EventAccessPolicy(config), [marker, secret, config.webhookSecretsFile]);
  write(config.webhookSecretsFile, { instances: { [marker]: "too-short" } });
  assertSanitized(() => new EventAccessPolicy(config), [marker, config.webhookSecretsFile]);
});

test("missing and nonregular files produce only the sanitized configuration error", (t) => {
  const { config, policy, write } = fixture(t);
  unlinkSync(config.policyFile);
  assertSanitized(() => new EventAccessPolicy(config), [config.policyFile]);
  write(config.policyFile, policy);
  unlinkSync(config.webhookSecretsFile);
  mkdirSync(config.webhookSecretsFile, { mode: 0o700 });
  assertSanitized(() => new EventAccessPolicy(config), [config.webhookSecretsFile]);
});

test("group/world-readable configuration files are rejected without changing permissions", (t) => {
  const { config } = fixture(t);
  for (const file of [config.policyFile, config.webhookSecretsFile]) {
    for (const mode of [0o640, 0o644, 0o604, 0o666]) {
      chmodSync(file, mode);
      assertSanitized(() => new EventAccessPolicy(config), [file]);
      assert.equal(statSync(file).mode & 0o777, mode);
      chmodSync(file, 0o600);
    }
  }
  assert.doesNotThrow(() => new EventAccessPolicy(config));
});

test("oversized configuration files are rejected without quoting their contents", (t) => {
  const { config, write } = fixture(t);
  write(config.webhookSecretsFile, marker + "a".repeat(64 * 1024));
  assertSanitized(() => new EventAccessPolicy(config), [marker, config.webhookSecretsFile]);
});

test("basic schema constraints reject malformed policies and weak or invalid ingress secrets", (t) => {
  const { config, policy, secrets, write } = fixture(t);
  const entry = { enabled: true, toolInstances: [], eventInstances: [] };
  for (const invalid of [
    { ...entry, enabled: "true" },
    { ...entry, toolInstances: [" first-instance"] },
    { ...entry, eventInstances: ["line\nbreak"] },
    { ...entry, toolInstances: ["a".repeat(129)] },
    { ...entry, eventInstances: ["a".repeat(129)] },
    { ...entry, toolInstances: Array(101).fill("first-instance") },
    { ...entry, eventInstances: Array(101).fill("personal-instance") },
    { ...entry, eventChatScope: "groups" },
    { ...entry, eventChatScope: null },
    { ...entry, allowEventText: "false" },
    { ...entry, allowEventText: null },
    { enabled: true, eventInstances: [] },
    { enabled: true, toolInstances: [] },
  ]) {
    write(config.policyFile, { principals: { owner: invalid } });
    assertSanitized(() => new EventAccessPolicy(config), [config.policyFile]);
  }
  write(config.policyFile, { principals: [] });
  assertSanitized(() => new EventAccessPolicy(config), [config.policyFile]);
  write(config.policyFile, policy);
  for (const invalid of ["a".repeat(31), "a".repeat(1025), "a".repeat(32) + " ", "a".repeat(32) + "\n", "=".repeat(32)]) {
    write(config.webhookSecretsFile, { instances: { "first-instance": invalid } });
    assertSanitized(() => new EventAccessPolicy(config), [config.webhookSecretsFile]);
  }
  write(config.webhookSecretsFile, secrets);
  assert.doesNotThrow(() => new EventAccessPolicy(config));
});

test("live reload fails closed on revocation, parse failures, missing files and changed permissions", (t) => {
  const { config, policy, secrets, write } = fixture(t);
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  const access = new EventAccessPolicy(config);
  write(config.policyFile, { principals: {} });
  assert.equal(access.permits("synthetic-owner", ["personal-instance"]), false);
  assert.equal(access.permitsTools("synthetic-owner", ["first-instance"]), false);
  assert.equal(access.eventSettingsFor("synthetic-owner"), undefined);
  write(config.policyFile, marker);
  assert.deepEqual(access.instancesFor("synthetic-owner"), []);
  assert.deepEqual(access.toolInstancesFor("synthetic-owner"), []);
  assert.equal(access.eventSettingsFor("synthetic-owner"), undefined);
  write(config.policyFile, policy);
  assert.equal(access.permits("synthetic-owner", ["personal-instance"]), true);
  assert.equal(access.permitsTools("synthetic-owner", ["first-instance"]), true);
  chmodSync(config.policyFile, 0o644);
  assert.deepEqual(access.instancesFor("synthetic-owner"), []);
  assert.deepEqual(access.toolInstancesFor("synthetic-owner"), []);
  assert.equal(access.eventSettingsFor("synthetic-owner"), undefined);
  chmodSync(config.policyFile, 0o600);
  write(config.webhookSecretsFile, marker);
  assert.equal(access.secretFor("first-instance"), undefined);
  write(config.webhookSecretsFile, secrets);
  assert.equal(access.secretFor("first-instance"), secret);
  unlinkSync(config.webhookSecretsFile);
  assert.equal(access.secretFor("first-instance"), undefined);
  assert.deepEqual(errors, []);
});

test("empty private policy and secret maps are valid but grant no access", (t) => {
  const { config, write } = fixture(t);
  write(config.policyFile, { principals: {} });
  write(config.webhookSecretsFile, { instances: {} });
  const access = new EventAccessPolicy(config);
  assert.deepEqual(access.instancesFor("synthetic-owner"), []);
  assert.deepEqual(access.toolInstancesFor("synthetic-owner"), []);
  assert.equal(access.eventSettingsFor("synthetic-owner"), undefined);
  assert.equal(access.secretFor("first-instance"), undefined);
});

test("event defaults allow only individual chats without text; broader access requires explicit fields", (t) => {
  const { config, policy, write } = fixture(t);
  const access = new EventAccessPolicy(config);
  assert.deepEqual(access.eventSettingsFor("synthetic-owner"), { chatScope: "individual", allowText: false });
  const returned = access.eventSettingsFor("synthetic-owner");
  returned.allowText = true;
  assert.deepEqual(access.eventSettingsFor("synthetic-owner"), { chatScope: "individual", allowText: false });
  write(config.policyFile, { principals: { "synthetic-owner": {
    ...policy.principals["synthetic-owner"], eventChatScope: "all", allowEventText: true,
  } } });
  assert.deepEqual(access.eventSettingsFor("synthetic-owner"), { chatScope: "all", allowText: true });
  write(config.policyFile, { principals: { "synthetic-owner": {
    ...policy.principals["synthetic-owner"], eventChatScope: "individual", allowEventText: false,
  } } });
  assert.deepEqual(access.eventSettingsFor("synthetic-owner"), { chatScope: "individual", allowText: false });
});

test("empty tool or event grants are valid and do not borrow access from the other list", (t) => {
  const { config, write } = fixture(t);
  for (const [toolInstances, eventInstances] of [
    [[], []], [["first-instance"], []], [[], ["personal-instance"]],
  ]) {
    write(config.policyFile, { principals: { owner: { enabled: true, toolInstances, eventInstances } } });
    const access = new EventAccessPolicy(config);
    assert.deepEqual(access.toolInstancesFor("owner"), toolInstances);
    assert.deepEqual(access.instancesFor("owner"), eventInstances);
    assert.equal(access.permitsTools("owner", ["first-instance"]), toolInstances.length > 0);
    assert.equal(access.permits("owner", ["personal-instance"]), eventInstances.length > 0);
    assert.equal(access.permitsTools("owner", ["personal-instance"]), false);
    assert.equal(access.permits("owner", ["first-instance"]), false);
    assert.deepEqual(access.eventSettingsFor("owner"), { chatScope: "individual", allowText: false });
  }
});

test("revoking one grant preserves the other; disabling a principal revokes both and its event settings", (t) => {
  const { config, policy, write } = fixture(t);
  const access = new EventAccessPolicy(config);
  const initial = policy.principals["synthetic-owner"];
  write(config.policyFile, { principals: { "synthetic-owner": { ...initial, eventInstances: [] } } });
  assert.equal(access.permits("synthetic-owner", ["personal-instance"]), false);
  assert.equal(access.permitsTools("synthetic-owner", ["first-instance"]), true);
  write(config.policyFile, { principals: { "synthetic-owner": { ...initial, toolInstances: [] } } });
  assert.equal(access.permits("synthetic-owner", ["personal-instance"]), true);
  assert.equal(access.permitsTools("synthetic-owner", ["first-instance"]), false);
  write(config.policyFile, { principals: { "synthetic-owner": { ...initial, enabled: false } } });
  assert.deepEqual(access.instancesFor("synthetic-owner"), []);
  assert.deepEqual(access.toolInstancesFor("synthetic-owner"), []);
  assert.equal(access.eventSettingsFor("synthetic-owner"), undefined);
});

test("legacy instances is rejected on startup and reload instead of being migrated into either grant", (t) => {
  const { config, policy, write } = fixture(t);
  const access = new EventAccessPolicy(config);
  for (const old of [
    { enabled: true, instances: ["first-instance"] },
    { ...policy.principals["synthetic-owner"], instances: ["first-instance"] },
  ]) {
    write(config.policyFile, { principals: { "synthetic-owner": old } });
    assertSanitized(() => new EventAccessPolicy(config), [config.policyFile]);
    assert.deepEqual(access.toolInstancesFor("synthetic-owner"), []);
    assert.deepEqual(access.instancesFor("synthetic-owner"), []);
    assert.equal(access.eventSettingsFor("synthetic-owner"), undefined);
  }
});

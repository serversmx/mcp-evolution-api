import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EventStore } from "../dist/events/store.js";

const now = Date.parse("2026-10-11T12:00:00.000Z");
const day = 86_400_000;

function subscription(id = "synthetic-subscription", overrides = {}) {
  return {
    id,
    subject: "synthetic-owner",
    issuer: "https://issuer.example.test/oidc",
    arguments: { instances: ["synthetic-instance"], chat_ids: ["synthetic-chat@lid"], include_text: false },
    url: "https://callback.example.test/events",
    secret: "synthetic-secret-" + "a".repeat(32),
    createdAt: now - 1_000,
    expiresAt: now + 2 * day,
    ...overrides,
  };
}

function delivery(subscriptionId, eventId = "synthetic-event") {
  return { subscriptionId, eventId, body: JSON.stringify({ id: eventId, type: "synthetic" }) };
}

function memoryStore(t, maxPending) {
  const store = new EventStore(":memory:", maxPending);
  t.after(() => store.close());
  return store;
}

function diskFixture(t, maxPending) {
  const directory = mkdtempSync(join(tmpdir(), "mcp-events-store-test-"));
  const path = join(directory, "events.sqlite");
  const stores = new Set();
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    path,
    open() {
      const store = new EventStore(path, maxPending);
      stores.add(store);
      return store;
    },
    close(store) {
      store.close();
      stores.delete(store);
    },
  };
}

test("subscriptions, secret rotation, queued bodies and deduplication survive reopening SQLite", (t) => {
  const fixture = diskFixture(t);
  let store = fixture.open();
  const saved = subscription("persisted", {
    previousSecret: "synthetic-previous-secret",
    rotateUntil: now + 60_000,
  });
  store.save(saved, 5);
  const queued = delivery(saved.id);
  assert.equal(store.ingest(queued.eventId, [queued], now), true);
  fixture.close(store);

  store = fixture.open();
  assert.deepEqual(store.get(saved.id), saved);
  assert.deepEqual(store.counts(), { subscriptions: 1, pending: 1, seen: 1 });
  assert.equal(store.ingest(queued.eventId, [queued], now + 1), false);
  const claimed = store.claim(now);
  assert.equal(claimed.subscriptionId, saved.id);
  assert.equal(claimed.eventId, queued.eventId);
  assert.equal(claimed.body, queued.body);
  assert.equal(claimed.attempts, 0);
  assert.equal(typeof claimed.leaseToken, "string");
  assert.ok(claimed.leaseToken.length > 0);
  store.finish(claimed);
  fixture.close(store);

  store = fixture.open();
  assert.deepEqual(store.counts(), { subscriptions: 1, pending: 0, seen: 1 });
  assert.equal(store.claim(now + 60_000), undefined);
  assert.equal(store.ingest(queued.eventId, [queued], now + 60_000), false);
});

test("one ingest atomically deduplicates an event and fans it out once per subscription", (t) => {
  const store = memoryStore(t);
  for (const id of ["first", "second"]) store.save(subscription(id), 5);
  const deliveries = [delivery("first"), delivery("second"), delivery("first")];
  assert.equal(store.ingest("synthetic-event", deliveries, now), true);
  assert.deepEqual(store.counts(), { subscriptions: 2, pending: 2, seen: 1 });
  assert.equal(store.ingest("synthetic-event", deliveries, now), false);
  assert.deepEqual(store.counts(), { subscriptions: 2, pending: 2, seen: 1 });
  const claimed = [store.claim(now), store.claim(now)];
  assert.deepEqual(new Set(claimed.map((item) => item.subscriptionId)), new Set(["first", "second"]));
  assert.equal(store.claim(now), undefined);
});

test("an insertion failure rolls back both the dedup record and earlier fanout writes", (t) => {
  const fixture = diskFixture(t);
  const store = fixture.open();
  store.save(subscription("first"), 5);
  store.save(subscription("reject-synthetic-write"), 5);
  const injectedFailure = new DatabaseSync(fixture.path);
  try {
    // Inject a deterministic SQLite write failure without depending on private EventStore fields.
    injectedFailure.exec(`CREATE TRIGGER fail_synthetic_insert BEFORE INSERT ON deliveries
      WHEN NEW.subscription_id='reject-synthetic-write'
      BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`);
    const deliveries = [delivery("first"), delivery("reject-synthetic-write")];
    assert.throws(() => store.ingest("synthetic-event", deliveries, now), /synthetic write failure/);
    assert.deepEqual(store.counts(), { subscriptions: 2, pending: 0, seen: 0 });
    injectedFailure.exec("DROP TRIGGER fail_synthetic_insert");
    assert.equal(store.ingest("synthetic-event", deliveries, now), true);
    assert.deepEqual(store.counts(), { subscriptions: 2, pending: 2, seen: 1 });
  } finally {
    injectedFailure.close();
  }
});

test("separate SQLite connections exclude a claimed delivery until its exact 60-second expiry", (t) => {
  const fixture = diskFixture(t);
  const first = fixture.open();
  const second = fixture.open();
  first.save(subscription(), 5);
  first.ingest("synthetic-event", [delivery("synthetic-subscription")], now);
  const lease = first.claim(now);
  assert.ok(lease);
  assert.equal(second.claim(now), undefined);
  assert.equal(second.claim(now + 59_999), undefined);
  const reclaimed = second.claim(now + 60_000);
  assert.equal(reclaimed.eventId, lease.eventId);
  assert.notEqual(reclaimed.leaseToken, lease.leaseToken);
  assert.equal(reclaimed.attempts, 0);
  assert.equal(first.claim(now + 60_000), undefined);

  first.finish(lease);
  first.retry(lease, now + 60_001);
  assert.equal(second.counts().pending, 1, "a stale lease cannot finish the reclaimed delivery");
  assert.equal(first.claim(now + 60_001), undefined, "a stale retry cannot release the current lease");
  second.finish(reclaimed);
  assert.equal(first.counts().pending, 0);
});

test("retry requires the current lease and schedules exactly one later attempt", (t) => {
  const store = memoryStore(t);
  store.save(subscription(), 5);
  store.ingest("synthetic-event", [delivery("synthetic-subscription")], now);
  const first = store.claim(now);
  const nextAttempt = now + 10_000;
  store.retry(first, nextAttempt);
  store.retry(first, now); // The released lease must no longer change attempts or the schedule.
  store.finish(first);
  assert.equal(store.counts().pending, 1);
  assert.equal(store.claim(nextAttempt - 1), undefined);
  const second = store.claim(nextAttempt);
  assert.equal(second.attempts, 1);
  assert.notEqual(second.leaseToken, first.leaseToken);
  store.finish(first);
  assert.equal(store.counts().pending, 1);
  store.retry(second, nextAttempt + 20_000);
  assert.equal(store.claim(nextAttempt + 19_999), undefined);
  const third = store.claim(nextAttempt + 20_000);
  assert.equal(third.attempts, 2);
  store.finish(third);
  assert.equal(store.counts().pending, 0);
});

test("unsubscribe cascades pending and leased deliveries without reviving them on late retries", (t) => {
  const store = memoryStore(t);
  store.save(subscription("removed"), 5);
  store.save(subscription("remaining"), 5);
  store.ingest("first-event", [delivery("removed", "first-event")], now);
  const leased = store.claim(now);
  store.ingest("second-event", [delivery("removed", "second-event"), delivery("remaining", "second-event")], now);
  store.remove("removed");
  assert.equal(store.get("removed"), undefined);
  assert.deepEqual(store.counts(), { subscriptions: 1, pending: 1, seen: 2 });
  store.retry(leased, now);
  store.finish(leased);
  assert.equal(store.counts().pending, 1);
  assert.equal(store.claim(now).subscriptionId, "remaining");
  store.remove("remaining");
  assert.deepEqual(store.counts(), { subscriptions: 0, pending: 0, seen: 2 });
});

test("expired subscriptions cannot enqueue or claim and pruning removes their queued rows", (t) => {
  const store = memoryStore(t);
  store.save(subscription("expires-now", { expiresAt: now }), 5);
  store.save(subscription("live"), 5);
  store.ingest("before-expiry", [delivery("expires-now", "before-expiry")], now - 1);
  store.ingest("at-expiry", [delivery("expires-now", "at-expiry")], now);
  assert.equal(store.counts().pending, 1, "the expired subscription did not receive another row");
  assert.equal(store.claim(now), undefined);
  assert.deepEqual(store.active(now).map((item) => item.id), ["live"]);
  store.prune(now);
  assert.equal(store.get("expires-now"), undefined);
  assert.deepEqual(store.counts(), { subscriptions: 1, pending: 0, seen: 2 });
});

test("pruning expires dedup records at 24 hours and clears only elapsed rotation secrets", (t) => {
  const store = memoryStore(t);
  store.save(subscription("rotated", { previousSecret: "synthetic-old", rotateUntil: now }), 5);
  store.save(subscription("still-overlapping", { previousSecret: "synthetic-old-2", rotateUntil: now + 1 }), 5);
  store.ingest("synthetic-event", [delivery("rotated")], now);
  store.finish(store.claim(now));
  store.prune(now);
  assert.equal(store.get("rotated").previousSecret, undefined);
  assert.equal(store.get("rotated").rotateUntil, undefined);
  assert.equal(store.get("rotated").secret, subscription().secret);
  assert.equal(store.get("still-overlapping").previousSecret, "synthetic-old-2");
  store.prune(now + day - 1);
  assert.equal(store.ingest("synthetic-event", [delivery("rotated")], now + day - 1), false);
  store.prune(now + day);
  assert.equal(store.counts().seen, 0);
  assert.equal(store.ingest("synthetic-event", [delivery("rotated")], now + day), true);
});

test("subscription quota is per issuer and subject, while renewals remain possible at capacity", (t) => {
  const store = memoryStore(t);
  const initial = subscription("first");
  store.save(initial, 2);
  store.save(subscription("second"), 2);
  assert.throws(() => store.save(subscription("over-quota"), 2), /subscription_capacity/);
  assert.equal(store.get("over-quota"), undefined);
  assert.deepEqual(store.counts(), { subscriptions: 2, pending: 0, seen: 0 });
  const renewed = { ...initial, secret: "synthetic-renewed-secret", previousSecret: initial.secret,
    rotateUntil: now + 60_000, expiresAt: now + 3 * day };
  store.save(renewed, 2);
  assert.deepEqual(store.get(initial.id), renewed);
  store.save(subscription("different-subject", { subject: "another-synthetic-owner" }), 2);
  store.save(subscription("different-issuer", { issuer: "https://other-issuer.example.test/oidc" }), 2);
  assert.equal(store.counts().subscriptions, 4);
  store.remove("second");
  store.save(subscription("replacement"), 2);
  assert.equal(store.counts().subscriptions, 4);
});

test("backpressure does not mark a rejected event seen or partially enqueue its fanout", (t) => {
  const store = memoryStore(t, 2);
  store.save(subscription("first"), 5);
  store.save(subscription("second"), 5);
  store.ingest("occupying-event", [delivery("first", "occupying-event")], now);
  const fanout = [delivery("first", "retryable-event"), delivery("second", "retryable-event")];
  assert.throws(() => store.ingest("retryable-event", fanout, now), /delivery_capacity/);
  assert.deepEqual(store.counts(), { subscriptions: 2, pending: 1, seen: 1 });
  store.finish(store.claim(now));
  assert.equal(store.ingest("retryable-event", fanout, now + 1), true);
  assert.deepEqual(store.counts(), { subscriptions: 2, pending: 2, seen: 2 });
});

test("new on-disk state uses a 0700 directory and 0600 database, WAL and shared-memory files", (t) => {
  const fixture = diskFixture(t);
  const parent = join(fixture.directory, "new-private-directory");
  const path = join(parent, "state.sqlite");
  const store = new EventStore(path);
  try {
    store.save(subscription(), 5);
    assert.equal(statSync(parent).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    for (const suffix of ["-wal", "-shm"]) {
      assert.equal(existsSync(path + suffix), true);
      assert.equal(statSync(path + suffix).mode & 0o777, 0o600);
    }
  } finally {
    store.close();
  }
});

test("unsafe existing directory or database permissions are rejected without relaxing them", (t) => {
  const fixture = diskFixture(t);
  const publicDirectory = join(fixture.directory, "public-directory");
  mkdirSync(publicDirectory, { mode: 0o755 });
  chmodSync(publicDirectory, 0o755);
  const unsafePath = join(publicDirectory, "state.sqlite");
  assert.throws(() => new EventStore(unsafePath), /directory must be private/);
  assert.equal(existsSync(unsafePath), false);
  assert.equal(statSync(publicDirectory).mode & 0o777, 0o755);
  writeFileSync(fixture.path, "", { mode: 0o644 });
  chmodSync(fixture.path, 0o644);
  assert.throws(() => fixture.open(), /database must be a private regular file/);
  assert.equal(statSync(fixture.path).mode & 0o777, 0o644);
  chmodSync(fixture.path, 0o600);
  assert.deepEqual(fixture.open().counts(), { subscriptions: 0, pending: 0, seen: 0 });
});

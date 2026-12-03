import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventManager, EVENT_NAME } from '../dist/events/manager.js';
import { EventStore } from '../dist/events/store.js';
import { CallbackDeliveryError } from '../dist/events/delivery.js';

const issuer = 'https://identity.example.test';
const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const otherSecret = 'whsec_' + Buffer.alloc(32, 8).toString('base64');
const callback = 'https://receiver.example.test/events';
const baseTime = 1800000000000;
const params = (args = {}, overrides = {}) => ({ name: EVENT_NAME,
  arguments: { instances: ['alpha'], ...args }, delivery: { mode: 'webhook', url: callback, secret },
  cursor: null, ...overrides });
const unsubscribe = (request) => ({ name: request.name, arguments: request.arguments,
  delivery: { mode: 'webhook', url: request.delivery.url } });
const message = (id, now, overrides = {}) => ({ event: 'messages.upsert', instance: 'alpha',
  apikey: 'MUST_NOT_PERSIST', data: { key: { id, remoteJid: 'chat-a@example.test', fromMe: false },
    messageTimestamp: Math.floor(now / 1000), messageType: 'conversation',
    message: { conversation: 'synthetic text', base64: 'MUST_NOT_PERSIST' }, ...overrides } });
function setup(t, overrides = {}) {
  let now = baseTime;
  const policy = new Map([['alice', ['alpha', 'beta']], ['bob', ['beta']]]);
  const toolPolicy = new Map(policy);
  const settings = new Map([['alice', { chatScope: 'all', allowText: true }], ['bob', { chatScope: 'all', allowText: true }]]);
  const sent = [], verified = [];
  const allowed = new Set(['alice', 'bob']);
  const store = new EventStore(':memory:');
  const manager = new EventManager({ defaultTtlMs: 3600000, maxSubscriptions: 10, maxPendingDeliveries: 100 }, {
    instancesFor: (subject) => policy.get(subject) ?? [],
    permits: (subject, instances) => instances.length > 0 && instances.every(i => (policy.get(subject) ?? []).includes(i)),
    permitsTools: (subject, instances) => instances.length > 0 && instances.every(i => (toolPolicy.get(subject) ?? []).includes(i)),
    eventSettingsFor: subject => settings.get(subject),
    secretFor: () => undefined,
  }, store, issuer, allowed, { now: () => now, random: () => 0,
    verify: async (...args) => { verified.push(args); },
    send: async (...args) => { sent.push(args); return { status: 204, body: '' }; }, ...overrides });
  const principal = (subject = 'alice') => ({ subject, issuer, expiresAt: now + 7200000 });
  t.after(() => manager.close());
  return { manager, store, policy, toolPolicy, settings, sent, verified, principal, allowed, now: () => now, advance: ms => { now += ms; } };
}

test('tool grants are independent from event instances and event privacy settings', async t => {
  const s = setup(t);
  s.policy.set('alice', ['alpha']);
  s.settings.set('alice', { chatScope: 'individual', allowText: false });
  s.manager.authorizeTools(s.principal(), ['alpha', 'beta']);
  assert.throws(() => s.manager.authorize(s.principal(), ['beta']), { code: -32024 });
  s.toolPolicy.set('alice', ['beta']);
  s.manager.authorize(s.principal(), ['alpha']);
  assert.throws(() => s.manager.authorizeTools(s.principal(), ['alpha']), { code: -32024 });
  const event = s.manager.list(s.principal()).events[0];
  assert.deepEqual(event.inputSchema.properties.instances.items.enum, ['alpha']);
  assert.equal(event.inputSchema.properties.include_text.const, false);
  assert.equal(event.payloadSchema.properties.text, undefined);
  await assert.rejects(s.manager.subscribe(s.principal(), params({ include_text: true })), { code: -32024 });
  await assert.rejects(s.manager.subscribe(s.principal(), params({ chat_ids: ['120000000000000000@g.us'] })), { code: -32024 });
  assert.equal(s.verified.length, 0);
});

test('individual-only metadata policy delivers phone and LID, excluding all other chat kinds', async t => {
  const s = setup(t);
  s.settings.set('alice', { chatScope: 'individual', allowText: false });
  await s.manager.subscribe(s.principal(), params());
  const chats = ['15550000001@s.whatsapp.net', '123456789012345@lid', '120000000000000000@g.us',
    'status@broadcast', '12345@broadcast', '12345@newsletter', 'abc@s.whatsapp.net', 'abc@lid',
    '15550000001:1@s.whatsapp.net', '15550000001@s.whatsapp.net.example.test'];
  chats.forEach((chat, i) => s.manager.ingest(message('m' + i, s.now(), {
    key: { id: 'm' + i, remoteJid: chat, fromMe: false },
  }), 'alpha'));
  await s.manager.drain();
  assert.equal(s.sent.length, 2);
  for (const call of s.sent) {
    const payload = JSON.parse(call[4]);
    assert.deepEqual(Object.keys(payload.data).sort(), ['chat_id', 'from_me', 'instance', 'message_id', 'message_type']);
    assert.equal(payload.data.from_me, false);
    assert.equal(call[4].includes('synthetic text'), false);
    assert.equal(call[4].includes('MUST_NOT_PERSIST'), false);
  }
});

test('tightening chat/text policy stops old queued deliveries and refreshes before verification completes', async t => {
  const s = setup(t);
  await s.manager.subscribe(s.principal(), params());
  s.manager.ingest(message('group', s.now(), { key: { id: 'group', remoteJid: '120000000000000000@g.us', fromMe: false } }), 'alpha');
  s.settings.set('alice', { chatScope: 'individual', allowText: false });
  await s.manager.drain();
  assert.equal(s.sent.length, 0);
  assert.equal(s.store.counts().pending, 0);
  const s2 = setup(t);
  await s2.manager.subscribe(s2.principal(), params({ include_text: true }));
  s2.manager.ingest(message('private', s2.now()), 'alpha');
  s2.settings.set('alice', { chatScope: 'all', allowText: false });
  await s2.manager.drain();
  assert.equal(s2.sent.length, 0); assert.equal(s2.store.counts().subscriptions, 0);
  let finish;
  const s3 = setup(t, { verify: () => new Promise(resolve => { finish = resolve; }) });
  const pending = s3.manager.subscribe(s3.principal(), params({ include_text: true }));
  s3.settings.set('alice', { chatScope: 'individual', allowText: false }); finish();
  await assert.rejects(pending, { code: -32024 });
});

test('event discovery is scoped to verified subject/issuer and explicit instance ACL', t => {
  const s = setup(t);
  assert.deepEqual(s.manager.list(s.principal('bob')).events[0].inputSchema.properties.instances.items.enum, ['beta']);
  s.allowed.add('nobody');
  assert.deepEqual(s.manager.list(s.principal('nobody')), { events: [] });
  assert.throws(() => s.manager.list({ ...s.principal(), issuer: 'https://other.example.test' }), { code: -32024 });
  assert.throws(() => s.manager.list({ ...s.principal(), expiresAt: s.now() }), { code: -32024 });
});

test('subscription validates explicit scope, parameters and secret before any callback', async t => {
  const s = setup(t);
  for (const request of [params({}, { arguments: {} }), params({ instances: [] }), params({ unknown: true }),
    params({}, { cursor: 'replay' }), params({}, { maxAgeMs: 1 }),
    params({}, { delivery: { mode: 'webhook', url: callback, secret: 'bad' } })]) {
    await assert.rejects(s.manager.subscribe(s.principal(), request), { code: -32602 });
  }
  await assert.rejects(s.manager.subscribe(s.principal('bob'), params()), { code: -32024 });
  assert.equal(s.verified.length, 0);
  assert.equal(s.store.counts().subscriptions, 0);
});

test('identity is canonical/idempotent, verification bounded and owner separation persistent', async t => {
  const s = setup(t);
  const a = await s.manager.subscribe(s.principal(), params({ instances: ['beta', 'alpha'] }));
  const b = await s.manager.subscribe(s.principal(), params({ instances: ['alpha', 'beta', 'alpha'], include_text: false }));
  assert.equal(a.id, b.id);
  assert.equal(s.verified.length, 1);
  const bob = await s.manager.subscribe(s.principal('bob'), params({ instances: ['beta'] }));
  const alice = await s.manager.subscribe(s.principal(), params({ instances: ['beta'] }));
  assert.notEqual(bob.id, alice.id);
  assert.equal(s.store.counts().subscriptions, 3);
});

function captureLog(t) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => { lines.push(args.join(' ')); };
  t.after(() => { console.error = original; });
  return lines;
}

test('TTL is not tied to the access token expiry and never exceeds the request or configured lifetime', async t => {
  const s = setup(t);
  const hour = 3600000;
  const short = { ...s.principal(), expiresAt: s.now() + 300000 };
  assert.equal(s.store.get((await s.manager.subscribe(short, params({}, { ttlMs: null }))).id).expiresAt, s.now() + hour);
  assert.equal(s.store.get((await s.manager.subscribe(s.principal(), params({}, { ttlMs: 600000 }))).id).expiresAt, s.now() + 600000);
  assert.equal(s.store.get((await s.manager.subscribe(s.principal(), params({}, { ttlMs: 5 * hour }))).id).expiresAt, s.now() + hour);
  const result = await s.manager.subscribe(s.principal(), params({}, { ttlMs: 500, maxAgeMs: 0 }));
  assert.equal(Date.parse(result.refreshBefore), s.now() + 250);
  assert.equal(result.cursor, null);
  assert.equal(result.truncated, false);
});

test('refreshBefore leaves a margin of ten minutes, or half of a short lifetime', async t => {
  const s = setup(t);
  const log = captureLog(t);
  let result = await s.manager.subscribe(s.principal(), params({}, { ttlMs: null }));
  assert.equal(Date.parse(result.refreshBefore), s.now() + 3000000);
  assert.equal(s.store.get(result.id).expiresAt, s.now() + 3600000);
  result = await s.manager.subscribe(s.principal(), params({}, { ttlMs: 240000 }));
  assert.equal(Date.parse(result.refreshBefore), s.now() + 120000);
  assert.equal(s.store.get(result.id).expiresAt, s.now() + 240000);
  assert.match(log.at(-1), /grantedSec=240 refreshInSec=120$/);
});

test('subscribe logs one identifier-free line and marks renewals', async t => {
  const s = setup(t);
  const log = captureLog(t);
  const first = await s.manager.subscribe(s.principal(), params());
  s.advance(1800000);
  const second = await s.manager.subscribe(s.principal(), params({}, { ttlMs: 600000 }));
  assert.equal(first.id, second.id);
  assert.equal(s.store.get(second.id).expiresAt, s.now() + 600000);
  assert.equal(log.length, 2);
  assert.match(log[0], /^\[[^\]]+\] events\/subscribe ok renewal=false ttlMs=default grantedSec=3600 refreshInSec=3000$/);
  assert.match(log[1], /^\[[^\]]+\] events\/subscribe ok renewal=true ttlMs=600000 grantedSec=600 refreshInSec=300$/);
  for (const line of log) for (const secretValue of ['alice', callback, 'receiver.example.test', first.id, 'alpha', secret])
    assert.ok(!line.includes(secretValue), `log leaked ${secretValue}`);
});

test('an unknown subscribe field is rejected with -32602', async t => {
  const s = setup(t);
  await assert.rejects(s.manager.subscribe(s.principal(), { ...params(), surprise: true }), { code: -32602 });
  await assert.rejects(s.manager.subscribe(s.principal(), params({ surprise: true })), { code: -32602 });
});

test('no replay discards the ambiguous second before subscription creation', async t => {
  const s = setup(t);
  s.advance(900);
  await s.manager.subscribe(s.principal(), params());
  s.manager.ingest(message('ambiguous', s.now()), 'alpha');
  s.advance(100);
  s.manager.ingest(message('new', s.now()), 'alpha');
  await s.manager.drain();
  assert.equal(s.sent.length, 1);
  assert.equal(JSON.parse(s.sent[0][4]).data.message_id, 'new');
});

test('callback failure cannot activate or leak application data', async t => {
  const s = setup(t, { verify: async () => { throw new CallbackDeliveryError('challenge_failed'); } });
  await assert.rejects(s.manager.subscribe(s.principal(), params()), { code: -32015, data: { reason: 'challenge_failed' } });
  s.manager.ingest(message('m1', s.now()), 'alpha');
  await s.manager.drain();
  assert.equal(s.store.counts().subscriptions, 0);
  assert.equal(s.sent.length, 0);
});

test('unsubscribe during verification cancels activation, and unsubscribe is owner scoped/idempotent', async t => {
  let finish;
  const s = setup(t, { verify: () => new Promise(r => { finish = r; }) });
  const pending = s.manager.subscribe(s.principal(), params());
  s.manager.unsubscribe(s.principal(), unsubscribe(params()));
  finish();
  await assert.rejects(pending, { code: -32024 });
  assert.equal(s.store.counts().subscriptions, 0);
  const s2 = setup(t);
  const sub = await s2.manager.subscribe(s2.principal(), params());
  s2.manager.unsubscribe(s2.principal('bob'), unsubscribe(params()));
  assert.ok(s2.store.get(sub.id));
  s2.policy.delete('alice');
  assert.deepEqual(s2.manager.unsubscribe(s2.principal(), unsubscribe(params())), {});
  assert.deepEqual(s2.manager.unsubscribe(s2.principal(), unsubscribe(params())), {});
});

test('ingress strips raw secrets/media/text by default, deduplicates and enforces filters/newness', async t => {
  const s = setup(t);
  await s.manager.subscribe(s.principal(), params({ chat_ids: ['chat-a@example.test'] }));
  s.manager.ingest(message('m1', s.now()), 'alpha');
  s.manager.ingest(message('m1', s.now()), 'alpha');
  s.manager.ingest(message('old', s.now() - 1000), 'alpha');
  s.manager.ingest(message('own', s.now(), { key: { id: 'own', remoteJid: 'chat-a@example.test', fromMe: true } }), 'alpha');
  s.manager.ingest({ ...message('spoof', s.now()), instance: 'beta' }, 'alpha');
  s.manager.ingest({ ...message('history', s.now()), event: 'messages.set' }, 'alpha');
  await s.manager.drain();
  assert.equal(s.sent.length, 1);
  const payload = JSON.parse(s.sent[0][4]);
  assert.equal(payload.data.message_id, 'm1');
  assert.equal(payload.data.text, undefined);
  assert.equal(payload.data.from_me, false);
  assert.ok(!s.sent[0][4].includes('MUST_NOT_PERSIST'));
  assert.equal(payload.name, EVENT_NAME);
  assert.equal(payload.cursor, null);
});

test('explicit text and key rotation are scoped to their subscriptions', async t => {
  const s = setup(t);
  const request = params({ include_text: true });
  const sub = await s.manager.subscribe(s.principal(), request);
  s.advance(500);
  await s.manager.subscribe(s.principal(), { ...request, delivery: { ...request.delivery, secret: otherSecret } });
  assert.equal(s.store.get(sub.id).previousSecret, secret);
  s.manager.ingest(message('m2', s.now()), 'alpha');
  await s.manager.drain();
  assert.equal(s.sent[0][1], otherSecret);
  assert.equal(s.sent[0][5].previousSecret, secret);
  assert.equal(JSON.parse(s.sent[0][4]).data.text, 'synthetic text');
});

test('queued delivery rechecks ACL and principal allowlist, including revocation after ingest', async t => {
  for (const revoke of [s => s.policy.delete('alice'), s => s.allowed.delete('alice')]) {
    const s = setup(t);
    await s.manager.subscribe(s.principal(), params());
    s.manager.ingest(message('m1', s.now()), 'alpha');
    revoke(s);
    await s.manager.drain();
    assert.equal(s.sent.length, 0);
    assert.equal(s.store.counts().pending, 0);
  }
});

test('retry preserves event/body, uses bounded backoff, and 410/413 do not retry', async t => {
  const calls = [];
  const statuses = [503, 204, 413, 410];
  const s = setup(t, { send: async (...args) => { calls.push(args); return { status: statuses.shift(), body: '' }; } });
  await s.manager.subscribe(s.principal(), params());
  s.manager.ingest(message('m1', s.now()), 'alpha');
  await s.manager.drain();
  assert.equal(s.store.counts().pending, 1);
  s.advance(999); await s.manager.drain(); assert.equal(calls.length, 1);
  s.advance(1); await s.manager.drain();
  assert.equal(calls[0][3], calls[1][3]); assert.equal(calls[0][4], calls[1][4]);
  s.manager.ingest(message('m2', s.now()), 'alpha'); await s.manager.drain();
  assert.equal(s.store.counts().pending, 0);
  s.manager.ingest(message('m3', s.now()), 'alpha'); await s.manager.drain();
  assert.equal(s.store.counts().subscriptions, 0);
});

test('transient errors stop after eight attempts and expiry stops queued work', async t => {
  let calls = 0;
  const s = setup(t, { send: async () => { calls++; throw new CallbackDeliveryError('timeout'); } });
  await s.manager.subscribe(s.principal(), params());
  s.manager.ingest(message('m1', s.now()), 'alpha');
  for (let i = 0; i < 9; i++) { await s.manager.drain(); s.advance(130000); }
  assert.equal(calls, 8);
  assert.equal(s.store.counts().pending, 0);
  await s.manager.subscribe(s.principal(), params({}, { ttlMs: 500 }));
  s.manager.ingest(message('m2', s.now()), 'alpha');
  s.advance(501); await s.manager.drain();
  assert.equal(calls, 8);
});

for (const [label, renewedSecret] of [['unchanged secret', secret], ['rotated secret', otherSecret]]) {
  test(`a stale 410 cannot delete a renewal with ${label} or block later deliveries`, async t => {
    const calls = [];
    let finishFirst;
    const s = setup(t, { send: async (...args) => {
      calls.push(args);
      return calls.length === 1 ? new Promise(resolve => { finishFirst = resolve; }) : { status: 204, body: '' };
    } });
    const initial = await s.manager.subscribe(s.principal(), params());
    const oldRevision = s.store.get(initial.id).revision;
    // The unchanged-key renewal also keeps the same expiry and creation time;
    // neither timestamp nor secret equality can substitute for a fresh revision.
    if (renewedSecret !== secret) s.advance(600000);
    s.manager.ingest(message('old-attempt', s.now()), 'alpha');
    const draining = s.manager.drain();
    const renewed = await s.manager.subscribe(s.principal(), params({}, {
      delivery: { mode: 'webhook', url: callback, secret: renewedSecret },
    }));
    const currentRevision = s.store.get(renewed.id).revision;
    assert.equal(renewed.id, initial.id);
    assert.notEqual(currentRevision, oldRevision);
    s.manager.ingest(message('after-renewal', s.now()), 'alpha');
    finishFirst({ status: 410, body: '' });
    await draining;
    assert.equal(s.store.get(initial.id).revision, currentRevision);
    assert.deepEqual(s.store.counts(), { subscriptions: 1, pending: 0, seen: 2 });
    assert.deepEqual(calls.map(call => JSON.parse(call[4]).data.message_id), ['old-attempt', 'after-renewal']);
    assert.equal(calls[1][1], renewedSecret);
    s.advance(60000); await s.manager.drain();
    assert.equal(calls.length, 2, 'the old 410 must finish its attempt without retrying');
  });
}

test('a stale 410 cannot delete the same subscription ID after removal and recreation', async t => {
  const calls = [];
  let finishFirst;
  const s = setup(t, { send: async (...args) => {
    calls.push(args);
    return calls.length === 1 ? new Promise(resolve => { finishFirst = resolve; }) : { status: 204, body: '' };
  } });
  const request = params();
  const initial = await s.manager.subscribe(s.principal(), request);
  const oldRevision = s.store.get(initial.id).revision;
  s.manager.ingest(message('old-attempt', s.now()), 'alpha');
  const draining = s.manager.drain();
  s.manager.unsubscribe(s.principal(), unsubscribe(request));
  s.advance(1000);
  const recreated = await s.manager.subscribe(s.principal(), request);
  const currentRevision = s.store.get(recreated.id).revision;
  assert.equal(recreated.id, initial.id);
  assert.notEqual(currentRevision, oldRevision);
  s.manager.ingest(message('after-recreation', s.now()), 'alpha');
  finishFirst({ status: 410, body: '' });
  await draining;
  assert.equal(s.store.get(initial.id).revision, currentRevision);
  assert.deepEqual(s.store.counts(), { subscriptions: 1, pending: 0, seen: 2 });
  assert.deepEqual(calls.map(call => JSON.parse(call[4]).data.message_id), ['old-attempt', 'after-recreation']);
});

test('a 410 for the current subscription revision still removes it and cancels queued deliveries', async t => {
  let calls = 0;
  const s = setup(t, { send: async () => { calls++; return { status: 410, body: '' }; } });
  const sub = await s.manager.subscribe(s.principal(), params());
  s.manager.ingest(message('gone', s.now()), 'alpha');
  s.manager.ingest(message('canceled', s.now()), 'alpha');
  await s.manager.drain();
  assert.equal(s.store.get(sub.id), undefined);
  assert.deepEqual(s.store.counts(), { subscriptions: 0, pending: 0, seen: 2 });
  assert.equal(calls, 1);
});

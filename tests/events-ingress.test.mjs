import assert from "node:assert/strict";
import test from "node:test";
import { isIndividualChatId, normalizeEvolutionEvent, validateIngressAuthorization } from "../dist/events/ingress.js";

const nowMs = Date.parse("2026-10-11T12:00:00.000Z");
const instance = "test-instance";
const seconds = nowMs / 1_000;

function event() {
  return {
    event: "messages.upsert",
    instance,
    data: {
      key: { id: "synthetic-message-1", remoteJid: "123456789@s.whatsapp.net", fromMe: false },
      messageType: "conversation",
      messageTimestamp: seconds,
      message: { conversation: "Synthetic hello" },
    },
  };
}

const normalize = (value) => normalizeEvolutionEvent(value, instance, nowMs);

test("individual chat syntax accepts E.164 PN and opaque decimal LID without account lookups", () => {
  for (const value of ["1@s.whatsapp.net", "123456789@s.whatsapp.net", "1".repeat(15) + "@s.whatsapp.net",
    "0@lid", "000123@lid", "123456789012345678901234567890@lid", "1".repeat(252) + "@lid"]) {
    assert.equal(isIndividualChatId(value), true, value);
  }
  for (const value of ["0@s.whatsapp.net", "0123456789@s.whatsapp.net", "1".repeat(16) + "@s.whatsapp.net",
    "1".repeat(253) + "@lid"]) {
    assert.equal(isIndividualChatId(value), false, value);
  }
});

test("individual chat syntax rejects groups, other domains, devices and malformed JIDs", () => {
  const invalid = ["", "123456789", "+123456789@s.whatsapp.net", "123-456@s.whatsapp.net",
    "(123)456@s.whatsapp.net", "123:2@s.whatsapp.net", "123:0@lid", "123_1@lid", "123_0:0@s.whatsapp.net",
    "123-456@g.us", "123@g.us", "123@broadcast", "status@broadcast", "123@newsletter",
    "123@c.us", "123@hosted", "123@hosted.lid", "123@bot", "123@unknown", "@lid", "person@lid",
    "123@LID", "123@S.WHATSAPP.NET", "123@@lid", "123@lid.example", "123@s.whatsapp.net@lid",
    " 123@lid", "123@lid ", "123@lid\n", "123@lid\r\n", "123@lid\u0000", "1 23@lid",
    "１２３@lid", "١٢٣@s.whatsapp.net", "123\u200b@lid", "123@lid\ud800"];
  for (const value of invalid) assert.equal(isIndividualChatId(value), false, JSON.stringify(value));
  for (const value of [undefined, null, true, 123, 123n, Symbol("jid"), {}, [], new String("123@lid"),
    { toString() { assert.fail("validation must not coerce objects"); } }]) {
    assert.equal(isIndividualChatId(value), false);
  }
});

test("normalization allowlists message fields and leaves the webhook unchanged", () => {
  const raw = event();
  Object.assign(raw, { apikey: "synthetic-api-key", sender: "private sender", server_url: "private server" });
  Object.assign(raw.data, { profile: "private profile", pushName: "private name", base64: "private media" });
  raw.data.message.imageMessage = { url: "private media URL", caption: "private caption" };
  const before = structuredClone(raw);
  assert.deepEqual(normalize(raw), {
    instance,
    messageId: "synthetic-message-1",
    chatId: "123456789@s.whatsapp.net",
    messageType: "conversation",
    timestamp: "2026-10-11T12:00:00.000Z",
    text: "Synthetic hello",
  });
  assert.deepEqual(raw, before);
});

test("only exact upsert events for the authenticated instance are admitted", () => {
  for (const name of ["messages.set", "history", "messages.update", "MESSAGES_UPSERT", "messages.upsert "]) {
    assert.equal(normalize({ ...event(), event: name }), null);
  }
  for (const other of ["", "other-instance", " test-instance", null, 1]) {
    assert.equal(normalize({ ...event(), instance: other }), null);
  }
  assert.equal(normalize({ ...event(), data: [event().data] }), null);
  for (const invalid of [null, false, "string", [], {}]) assert.equal(normalize(invalid), null);
  assert.equal(normalizeEvolutionEvent(event(), "", nowMs), null);
});

test("outbound and ambiguous fromMe flags are rejected", () => {
  for (const fromMe of [true, "false", 0, null, undefined]) {
    const raw = event();
    if (fromMe === undefined) delete raw.data.key.fromMe;
    else raw.data.key.fromMe = fromMe;
    assert.equal(normalize(raw), null);
  }
});

test("explicit group or ambiguous isGroup flags are rejected at every metadata level", () => {
  for (const location of ["envelope", "data", "key"]) {
    for (const flag of [true, "true", "false", 0, 1, null, {}, []]) {
      const raw = event();
      const record = location === "envelope" ? raw : location === "data" ? raw.data : raw.data.key;
      record.isGroup = flag;
      assert.equal(normalize(raw), null, `${location}: ${JSON.stringify(flag)}`);
    }
    const raw = event();
    (location === "envelope" ? raw : location === "data" ? raw.data : raw.data.key).isGroup = false;
    assert.equal(normalize(raw)?.chatId, raw.data.key.remoteJid);
  }
  const quoted = event();
  quoted.data.message.contextInfo = { quotedMessage: { isGroup: true } };
  assert.equal(normalize(quoted)?.chatId, quoted.data.key.remoteJid);
});

test("alternate JIDs cannot turn a group into an individual or contradict the primary", () => {
  for (const [primary, alternate] of [["123-456@g.us", "123456789@s.whatsapp.net"],
    ["123456789@s.whatsapp.net", "123-456@g.us"], ["123@lid", "status@broadcast"],
    ["123@lid", "123@newsletter"], ["123@lid", "123:2@lid"], ["123@lid", "unknown"],
    ["123@lid", ""], ["123@lid", 123]]) {
    const raw = event();
    Object.assign(raw.data.key, { remoteJid: primary, remoteJidAlt: alternate, isGroup: false });
    assert.equal(normalize(raw), null);
  }
  for (const [primary, alternate] of [["123@lid", "123456789@s.whatsapp.net"],
    ["123456789@s.whatsapp.net", "987@lid"], ["123456789@s.whatsapp.net", "123456789@s.whatsapp.net"],
    ["123@lid", null]]) {
    const raw = event();
    Object.assign(raw.data.key, { remoteJid: primary, remoteJidAlt: alternate });
    assert.equal(normalize(raw)?.chatId, primary);
  }
});

test("only the primary remoteJid controls identity; group participants and aliases cannot replace it", () => {
  const raw = event();
  raw.data.key.remoteJid = "123-456@g.us";
  raw.data.key.participant = "123456789@s.whatsapp.net";
  raw.data.key.participantAlt = "123@lid";
  raw.data.key.isGroup = false;
  raw.data.remoteJid = "123456789@s.whatsapp.net";
  raw.remoteJidAlt = "123@lid";
  const result = normalize(raw);
  assert.equal(result.chatId, "123-456@g.us");
  assert.equal(isIndividualChatId(result.chatId), false);
  delete raw.data.key.remoteJid;
  raw.data.key.remoteJidAlt = "123@lid";
  assert.equal(normalize(raw), null);
});

test("explicit append/history types are rejected at either envelope level", () => {
  for (const location of ["envelope", "data"]) {
    for (const type of ["append", "history", "unknown", null]) {
      const raw = event();
      (location === "envelope" ? raw : raw.data).type = type;
      assert.equal(normalize(raw), null);
    }
    const raw = event();
    (location === "envelope" ? raw : raw.data).type = "notify";
    assert.ok(normalize(raw));
  }
});

test("occurrence time is required and receipt or envelope time is never substituted", () => {
  for (const timestamp of [undefined, null, "", " 1791720000", "2026-10-11T12:00:00Z", 0, -1,
    NaN, Infinity, seconds + 0.5, nowMs, { low: seconds, high: 0 }]) {
    const raw = event();
    raw.date_time = "2026-10-11T12:00:00.000Z";
    if (timestamp === undefined) delete raw.data.messageTimestamp;
    else raw.data.messageTimestamp = timestamp;
    assert.equal(normalize(raw), null);
  }
  const raw = event();
  raw.data.messageTimestamp = String(seconds);
  assert.equal(normalize(raw)?.timestamp, "2026-10-11T12:00:00.000Z");
  for (const clock of [NaN, Infinity, -1, 0, nowMs + 0.5]) {
    assert.equal(normalizeEvolutionEvent(event(), instance, clock), null);
  }
});

test("the five minute age and sixty second future windows include their exact boundaries", () => {
  for (const [offset, accepted] of [[-301, false], [-300, true], [60, true], [61, false]]) {
    const raw = event();
    raw.data.messageTimestamp = seconds + offset;
    assert.equal(normalize(raw) !== null, accepted, `offset ${offset}s`);
  }
});

test("message identifiers are bounded, nonempty strings without controls or prototype names", () => {
  for (const field of ["id", "remoteJid"]) {
    for (const value of ["", " ", " value", "a b", "a\nb", "a\u0000b", "a\u007fb", "\ud800",
      "__proto__", "prototype", "constructor", "x".repeat(257), 123, null]) {
      const raw = event();
      raw.data.key[field] = value;
      assert.equal(normalize(raw), null, `${field}: ${JSON.stringify(value)}`);
    }
  }
  const raw = event();
  raw.data.key.remoteJid = "123456789@lid";
  assert.equal(normalize(raw)?.chatId, "123456789@lid");
  raw.data.messageType = "x".repeat(65);
  assert.equal(normalize(raw), null);
});

test("prototype keys, inherited records, accessors and cycles are rejected without invoking getters", () => {
  for (const key of ["__proto__", "prototype", "constructor"]) {
    const raw = event();
    raw.data.message = JSON.parse(`{"${key}":{"polluted":true},"conversation":"ignored"}`);
    assert.equal(normalize(raw), null);
  }
  const inherited = event();
  inherited.data.key = Object.create(inherited.data.key);
  assert.equal(normalize(inherited), null);
  const raw = event();
  let invoked = false;
  Object.defineProperty(raw, "unexpected", { enumerable: true, get() { invoked = true; return "value"; } });
  assert.equal(normalize(raw), null);
  assert.equal(invoked, false);
  const cyclic = event();
  cyclic.extra = cyclic;
  assert.equal(normalize(cyclic), null);
  assert.equal(Object.prototype.polluted, undefined);
});

test("only conversation and extended text are included; captions and media remain absent", () => {
  const raw = event();
  raw.data.messageType = "extendedTextMessage";
  raw.data.message = { extendedTextMessage: { text: "Synthetic extended text", contextInfo: { quotedMessage: "private" } } };
  assert.equal(normalize(raw)?.text, "Synthetic extended text");
  raw.data.messageType = "imageMessage";
  raw.data.message = { imageMessage: { caption: "do not publish", base64: "do not publish" } };
  assert.equal(Object.hasOwn(normalize(raw), "text"), false);
});

test("text is capped at 4096 Unicode characters without broken UTF-8 or surrogate pairs", () => {
  const raw = event();
  raw.data.message.conversation = "a".repeat(4095) + "😀" + "discard";
  assert.equal(normalize(raw)?.text, "a".repeat(4095) + "😀");
  raw.data.message.conversation = "😀".repeat(4097);
  const result = normalize(raw).text;
  assert.equal(Array.from(result).length, 4096);
  assert.equal(Buffer.from(result, "utf8").toString("utf8"), result);
  raw.data.message.conversation = "before\ud800after";
  assert.equal(normalize(raw)?.text, "before�after");
});

test("authorization accepts only the matching dedicated Bearer secret", () => {
  const secret = "s".repeat(32);
  assert.equal(validateIngressAuthorization(`Bearer ${secret}`, secret), true);
  assert.equal(validateIngressAuthorization(`bearer ${secret}`, secret), true);
  for (const header of [undefined, "", secret, `Basic ${secret}`, `Bearer ${"t".repeat(32)}`,
    `Bearer ${"s".repeat(31)}`, `Bearer  ${secret}`, `Bearer\t${secret}`, ` Bearer ${secret}`,
    `Bearer ${secret} `, `Bearer ${secret}\n`, `Bearer ${secret}\r\n`, `Bearer ${secret},other`]) {
    assert.equal(validateIngressAuthorization(header, secret), false);
  }
});

test("authorization fails closed for weak or malformed configured secrets; minimum is UTF-8 bytes", () => {
  for (const secret of ["", "s".repeat(31), "s".repeat(1025), "s".repeat(32) + " ", "s".repeat(32) + "\n",
    "s".repeat(32) + "\u0000", "s".repeat(32) + "\ud800"]) {
    assert.equal(validateIngressAuthorization(`Bearer ${secret}`, secret), false);
  }
  const unicodeSecret = "é".repeat(16);
  assert.equal(validateIngressAuthorization(`Bearer ${unicodeSecret}`, unicodeSecret), true);
  assert.equal(validateIngressAuthorization(`Bearer ${"é".repeat(15)}`, "é".repeat(15)), false);
  assert.equal(validateIngressAuthorization(`Bearer ${"s".repeat(32)}\ud800`, "s".repeat(32) + "�"), false);
});

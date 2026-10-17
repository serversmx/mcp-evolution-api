import { createHash, timingSafeEqual } from "node:crypto";

export interface NormalizedMessage {
  instance: string;
  messageId: string;
  chatId: string;
  messageType: string;
  timestamp: string;
  text?: string;
}

const MAX_AGE_MS = 5 * 60 * 1_000;
const MAX_FUTURE_MS = 60 * 1_000;
const MAX_TEXT_CHARACTERS = 4_096;
const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor"]);

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Reject non-JSON objects, accessors, cycles and prototype-pollution keys before reading fields. */
function isSafeJsonTree(value: unknown): boolean {
  const pending = [{ value, depth: 0 }];
  const seen = new WeakSet<object>();
  let visited = 0;
  while (pending.length > 0) {
    const entry = pending.pop()!;
    if (++visited > 10_000 || entry.depth > 64) return false;
    const current = entry.value;
    if (current === null || typeof current === "string" || typeof current === "boolean") continue;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (typeof current !== "object" || seen.has(current)) return false;
    if (Array.isArray(current)) {
      if (Object.getPrototypeOf(current) !== Array.prototype) return false;
    } else if (!isRecord(current)) {
      return false;
    }
    seen.add(current);
    for (const key of Reflect.ownKeys(current)) {
      if (typeof key !== "string" || RESERVED_KEYS.has(key)) return false;
      const descriptor = Object.getOwnPropertyDescriptor(current, key)!;
      if (!("value" in descriptor)) return false;
      pending.push({ value: descriptor.value, depth: entry.depth + 1 });
    }
  }
  return true;
}

function own(record: RecordValue, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

function isIdentifier(value: unknown, maxLength: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxLength
    && value === value.trim()
    && !/[\s\u0000-\u001f\u007f-\u009f]/u.test(value)
    && !RESERVED_KEYS.has(value)
    && Buffer.from(value, "utf8").toString("utf8") === value;
}

/**
 * Syntactic individual-chat policy, not an account lookup. PN JIDs use an E.164
 * number (1–15 digits, no leading zero); opaque numeric LIDs are not phone numbers.
 * The 256-character limit is local. Never normalize device/agent suffixes or aliases.
 */
export function isIndividualChatId(value: unknown): boolean {
  return isIdentifier(value, 256)
    && /^(?:[1-9][0-9]{0,14}@s\.whatsapp\.net|[0-9]+@lid)$/.test(value);
}

function isInstance(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 256
    && value === value.trim()
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
    && !RESERVED_KEYS.has(value)
    && Buffer.from(value, "utf8").toString("utf8") === value;
}

function occurrenceTime(value: unknown, nowMs: number): number | null {
  // Evolution 2.3.7 emits Unix seconds. Never substitute receipt time or the envelope's date_time.
  const seconds = typeof value === "string" && /^[0-9]{1,16}$/.test(value)
    ? Number(value)
    : value;
  if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) return null;
  const timestampMs = seconds * 1_000;
  if (!Number.isSafeInteger(timestampMs)
    || timestampMs < nowMs - MAX_AGE_MS
    || timestampMs > nowMs + MAX_FUTURE_MS) return null;
  return timestampMs;
}

function limitedText(value: string): string {
  // UTF-8 round-trip repairs isolated surrogates; iteration does not split a surrogate pair.
  const characters: string[] = [];
  for (const character of Buffer.from(value, "utf8").toString("utf8")) {
    if (characters.length === MAX_TEXT_CHARACTERS) break;
    characters.push(character);
  }
  return characters.join("");
}

/**
 * Keep only the fields needed by MCP Events; the Evolution envelope can contain an API key.
 * In 2.3.7 upserts accept both notify and append but omit that distinction in the webhook.
 * The age cutoff limits replay; the caller must also deduplicate durably and reject messages
 * older than each subscription's creation. Recent historical upserts cannot always be identified.
 */
export function normalizeEvolutionEvent(
  raw: unknown,
  expectedInstance: string,
  nowMs: number,
): NormalizedMessage | null {
  try {
    if (!isInstance(expectedInstance) || !Number.isSafeInteger(nowMs) || nowMs <= 0
      || !isSafeJsonTree(raw) || !isRecord(raw)) return null;
    if (own(raw, "event") !== "messages.upsert" || own(raw, "instance") !== expectedInstance) return null;

    const data = own(raw, "data");
    if (!isRecord(data)) return null;
    // A future/version-specific envelope may preserve Baileys' type. Only notify is eligible.
    for (const record of [raw, data]) {
      const type = own(record, "type");
      if (type !== undefined && type !== "notify") return null;
    }
    const key = own(data, "key");
    if (!isRecord(key) || own(key, "fromMe") !== false) return null;
    // Optional flags cannot contradict an individual event or coerce a group into
    // one. Inspect envelope metadata only, never flags inside quoted messages.
    for (const record of [raw, data, key]) {
      const isGroup = own(record, "isGroup");
      if (isGroup !== undefined && isGroup !== false) return null;
    }
    const messageId = own(key, "id");
    const chatId = own(key, "remoteJid");
    const messageType = own(data, "messageType");
    if (!isIdentifier(messageId, 256) || !isIdentifier(chatId, 256)
      || !isIdentifier(messageType, 64)) return null;
    // Baileys remoteJidAlt is an alternate PN/LID for a direct message. It never
    // supplies the chat identity or rescues a missing/non-individual remoteJid.
    const alternateChatId = own(key, "remoteJidAlt");
    if (alternateChatId !== undefined && alternateChatId !== null
      && (!isIndividualChatId(chatId) || !isIndividualChatId(alternateChatId))) return null;
    const timestampMs = occurrenceTime(own(data, "messageTimestamp"), nowMs);
    if (timestampMs === null) return null;

    const result: NormalizedMessage = {
      instance: expectedInstance,
      messageId,
      chatId,
      messageType,
      timestamp: new Date(timestampMs).toISOString(),
    };
    const message = own(data, "message");
    if (isRecord(message)) {
      const conversation = own(message, "conversation");
      const extended = own(message, "extendedTextMessage");
      const text = typeof conversation === "string"
        ? conversation
        : isRecord(extended) ? own(extended, "text") : undefined;
      if (typeof text === "string") result.text = limitedText(text);
    }
    return result;
  } catch {
    // Invalid untrusted structures (including throwing proxies) are simply not events.
    return null;
  }
}

/** Authenticate an instance-specific ingress secret without logging or comparing plaintexts. */
export function validateIngressAuthorization(
  authHeader: string | undefined,
  expectedSecret: string,
): boolean {
  if (typeof expectedSecret !== "string" || typeof authHeader !== "string") return false;
  const secretBytes = Buffer.byteLength(expectedSecret, "utf8");
  if (secretBytes < 32 || secretBytes > 1_024 || /\s|[\u0000-\u001f\u007f-\u009f]/u.test(expectedSecret)
    || Buffer.from(expectedSecret, "utf8").toString("utf8") !== expectedSecret
    || authHeader.length > 4_096) return false;
  const match = /^Bearer ([^\s]+)$/i.exec(authHeader);
  if (!match || match[0] !== authHeader || /[\u0000-\u001f\u007f-\u009f]/u.test(match[1])
    || Buffer.from(match[1], "utf8").toString("utf8") !== match[1]) return false;
  const supplied = createHash("sha256").update(match[1], "utf8").digest();
  const expected = createHash("sha256").update(expectedSecret, "utf8").digest();
  return timingSafeEqual(supplied, expected);
}

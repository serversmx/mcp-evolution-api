import { createHash } from "node:crypto";
import { z } from "zod";
import type { EventsConfig, EventAccessPolicy } from "./config.js";
import { CallbackDeliveryError, sendSignedCallback, verifyCallback, validateCallback } from "./delivery.js";
import { isIndividualChatId, normalizeEvolutionEvent } from "./ingress.js";
import { EventStore, type EventArguments, type PendingDelivery } from "./store.js";
import { PKG_NAME } from "../server.js";

/** Largest head start the client gets to renew before `refreshBefore` (capped at half the lifetime). */
export const REFRESH_MARGIN_MS = 600000;

export const EVENT_NAME = "whatsapp.message.received";
export interface EventPrincipal { subject: string; issuer: string; expiresAt: number }
export interface EventsHealth { active: number; nextExpiry: string | null; lastRenewalAgeSec: number | null }
export class EventRpcError extends Error {
  constructor(public readonly code: number, message: string, public readonly data?: Record<string, unknown>) {
    super(message);
  }
}
const invalid = () => new EventRpcError(-32602, "Invalid event parameters");
const forbidden = () => new EventRpcError(-32024, "Event access denied");
const bounded = (max: number) => z.string().min(1).max(max).refine((v) => v === v.trim() && !/[\x00-\x1f\x7f]/.test(v));
const argumentsSchema = z.object({
  instances: z.array(bounded(128)).min(1).max(20),
  chat_ids: z.array(bounded(256)).min(1).max(100).optional(),
  include_text: z.boolean().default(false),
}).strict().transform((args) => ({
  instances: [...new Set(args.instances)].sort(),
  ...(args.chat_ids && { chat_ids: [...new Set(args.chat_ids)].sort() }),
  include_text: args.include_text,
}));
const common = {
  name: z.literal(EVENT_NAME), arguments: argumentsSchema,
  _meta: z.record(z.unknown()).optional(),
};
const subscribeSchema = z.object({
  ...common,
  delivery: z.object({ mode: z.literal("webhook"), url: z.string().max(4096), secret: z.string().max(94) }).strict(),
  cursor: z.null().optional(),
  maxAgeMs: z.literal(0).optional(),
  ttlMs: z.number().int().positive().safe().nullable().optional(),
}).strict();
const unsubscribeSchema = z.object({
  ...common, delivery: z.object({ mode: z.literal("webhook"), url: z.string().url().max(4096) }).strict(),
}).strict();
function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }
function identity(principal: EventPrincipal, url: string, args: EventArguments): string {
  // Schema constructs object keys in a stable order and sorts set-valued arrays.
  return "sub_" + digest(JSON.stringify([principal.issuer, principal.subject, new URL(url).href, EVENT_NAME, args]));
}
type AccessPolicy = Pick<EventAccessPolicy, "instancesFor" | "permits" | "permitsTools" | "eventSettingsFor" | "secretFor">;
interface Dependencies {
  now?: () => number;
  verify?: typeof verifyCallback;
  send?: typeof sendSignedCallback;
  random?: () => number;
}

export class EventManager {
  private readonly now: () => number;
  private readonly verify: typeof verifyCallback;
  private readonly send: typeof sendSignedCallback;
  private readonly random: () => number;
  private readonly verified = new Map<string, number>();
  private readonly pending = new Map<string, { canceled: boolean }>();
  private timer?: ReturnType<typeof setInterval>;
  private draining?: Promise<void>;
  private closed = false;

  constructor(
    private readonly config: EventsConfig,
    private readonly policy: AccessPolicy,
    private readonly store: EventStore,
    private readonly issuer: string,
    private readonly allowedSubjects: Set<string> | undefined,
    deps: Dependencies = {},
  ) {
    this.now = deps.now ?? Date.now;
    this.verify = deps.verify ?? verifyCallback;
    this.send = deps.send ?? sendSignedCallback;
    this.random = deps.random ?? Math.random;
  }

  private principalAllowed(principal: EventPrincipal): boolean {
    return !this.closed && principal.issuer === this.issuer && Boolean(principal.subject) &&
      principal.expiresAt > this.now() && (!this.allowedSubjects || this.allowedSubjects.has(principal.subject));
  }

  authorize(principal: EventPrincipal, instances: string[]): void {
    if (!this.principalAllowed(principal) || !this.policy.permits(principal.subject, instances)) throw forbidden();
  }

  authorizeTools(principal: EventPrincipal, instances: string[]): void {
    if (!this.principalAllowed(principal) || !this.policy.permitsTools(principal.subject, instances)) throw forbidden();
  }

  private argumentsAllowed(subject: string, args: EventArguments): boolean {
    const settings = this.policy.eventSettingsFor(subject);
    return Boolean(settings && this.policy.permits(subject, args.instances) &&
      (!args.include_text || settings.allowText) &&
      (settings.chatScope !== "individual" || !args.chat_ids || args.chat_ids.every(isIndividualChatId)));
  }

  private chatAllowed(subject: string, chatId: string): boolean {
    const settings = this.policy.eventSettingsFor(subject);
    return Boolean(settings && (settings.chatScope === "all" || isIndividualChatId(chatId)));
  }

  list(principal: EventPrincipal) {
    if (!this.principalAllowed(principal)) throw forbidden();
    const allowed = this.policy.instancesFor(principal.subject);
    const settings = this.policy.eventSettingsFor(principal.subject);
    if (allowed.length === 0 || !settings) return { events: [] };
    return { events: [{
      name: EVENT_NAME,
      description: "A recent incoming WhatsApp message for explicitly selected, authorized instances. Own messages and known history events are excluded. " +
        (settings.chatScope === "individual" ? "Only validated individual phone/LID conversations; groups, status, newsletters and broadcasts are excluded. " : "") +
        (settings.allowText ? "Metadata only unless include_text is requested. " : "Metadata only; message text and attachments cannot be included. ") + "No replay.",
      delivery: ["webhook"],
      inputSchema: {
        type: "object", additionalProperties: false, required: ["instances"],
        properties: {
          instances: { type: "array", minItems: 1, maxItems: 20, uniqueItems: true,
            items: { type: "string", enum: allowed }, description: "Explicit account instances to monitor; no default is assumed." },
          chat_ids: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true,
            items: { type: "string", minLength: 1, maxLength: 256 }, description: settings.chatScope === "individual"
              ? "Optional exact individual phone/LID chat IDs. Omitting includes only eligible individual conversations."
              : "Optional exact chat IDs to restrict delivery." },
          include_text: { type: "boolean", default: false, ...(!settings.allowText && { const: false }),
            description: settings.allowText ? "Explicitly include up to 4096 characters of message text; media is never included." : "Must be false: this principal is authorized for metadata-only callbacks." },
        },
      },
      payloadSchema: {
        type: "object", additionalProperties: false,
        required: ["instance", "message_id", "chat_id", "message_type", "from_me"],
        properties: {
          instance: { type: "string" }, message_id: { type: "string" }, chat_id: { type: "string" },
          message_type: { type: "string" }, from_me: { type: "boolean", const: false },
          ...(settings.allowText && { text: { type: "string", maxLength: 4096 } }),
        },
      },
    }] };
  }

  async subscribe(principal: EventPrincipal, raw: unknown) {
    const parsed = subscribeSchema.safeParse(raw);
    if (!parsed.success) throw invalid();
    const { arguments: args, delivery, ttlMs } = parsed.data;
    this.authorize(principal, args.instances);
    if (!this.argumentsAllowed(principal.subject, args)) throw forbidden();
    try { validateCallback(delivery.url, delivery.secret); } catch { throw invalid(); }
    this.store.prune(this.now());
    const id = identity(principal, delivery.url, args);
    if (this.pending.has(id) || this.pending.size >= 100) {
      throw new EventRpcError(-32025, "A subscription verification is already pending or capacity was reached");
    }
    const pending = { canceled: false };
    this.pending.set(id, pending);
    try {
      const key = digest(JSON.stringify([principal.issuer, principal.subject, delivery.url, delivery.secret]));
      if ((this.verified.get(key) ?? 0) <= this.now()) {
        try { await this.verify(delivery.url, delivery.secret, id); }
        catch (err) {
          throw new EventRpcError(-32015, "Callback verification failed", {
            reason: err instanceof CallbackDeliveryError ? err.reason : "challenge_failed",
          });
        }
        if (this.verified.size >= 1000) this.verified.clear();
        this.verified.set(key, this.now() + 300000);
      }
      this.authorize(principal, args.instances);
      if (!this.argumentsAllowed(principal.subject, args)) throw forbidden();
      if (pending.canceled) throw forbidden();
      const now = this.now();
      // The lifetime is deliberately not tied to the access token's exp: the client must be able to renew
      // with its own token, and a token born mid-life would otherwise cut the subscription short. Safety
      // does not depend on it: every delivery (run) re-checks issuer, allowed subjects and arguments, and
      // deletes the subscription when they no longer pass. The principal was valid when this call began.
      const expiresAt = now + Math.min(ttlMs ?? this.config.defaultTtlMs, this.config.defaultTtlMs);
      const margin = Math.min(REFRESH_MARGIN_MS, Math.floor((expiresAt - now) / 2));
      const old = this.store.get(id);
      const rotating = old && old.secret !== delivery.secret;
      try {
        this.store.save({
          id, issuer: principal.issuer, subject: principal.subject, arguments: args,
          url: new URL(delivery.url).href, secret: delivery.secret,
          ...(rotating ? { previousSecret: old.secret, rotateUntil: now + 300000 } :
            old?.previousSecret && old.rotateUntil! > now ? { previousSecret: old.previousSecret, rotateUntil: old.rotateUntil } : {}),
          createdAt: old?.createdAt ?? now, expiresAt,
        }, this.config.maxSubscriptions, now);
      } catch { throw new EventRpcError(-32025, "Subscription storage unavailable or capacity reached"); }
      // One line per call and no identifiers (subject, subscription, callback, instances, chats, secrets).
      console.error(`[${PKG_NAME}] events/subscribe ok renewal=${old !== undefined} ttlMs=${ttlMs ?? "default"} ` +
        `grantedSec=${Math.round((expiresAt - now) / 1000)} refreshInSec=${Math.round((expiresAt - margin - now) / 1000)}`);
      return { id, refreshBefore: new Date(expiresAt - margin).toISOString(), cursor: null, truncated: false };
    } finally { this.pending.delete(id); }
  }

  /**
   * Aggregate subscription health for unauthenticated monitors: a count and two times, nothing that
   * identifies a subscription, account, chat, instance or callback.
   */
  health(): EventsHealth {
    const now = this.now();
    const state = this.store.health(now);
    return {
      active: state.active,
      nextExpiry: state.nextExpiry === null ? null : new Date(state.nextExpiry).toISOString(),
      lastRenewalAgeSec: state.lastRenewal === null ? null : Math.max(0, Math.floor((now - state.lastRenewal) / 1000)),
    };
  }

  unsubscribe(principal: EventPrincipal, raw: unknown) {
    const parsed = unsubscribeSchema.safeParse(raw);
    if (!parsed.success) throw invalid();
    // A revoked owner can still remove its own subscriptions; cannot address another user's ID.
    if (!this.principalAllowed(principal)) throw forbidden();
    const id = identity(principal, parsed.data.delivery.url, parsed.data.arguments);
    const pending = this.pending.get(id);
    if (pending) pending.canceled = true;
    this.store.remove(id);
    return {};
  }

  ingressSecret(instance: string): string | undefined { return this.policy.secretFor(instance); }

  ingest(raw: unknown, expectedInstance: string): void {
    const now = this.now();
    const message = normalizeEvolutionEvent(raw, expectedInstance, now);
    if (!message || this.closed) return;
    this.store.prune(now);
    const eventId = "evt_" + digest(JSON.stringify([message.instance, message.chatId, message.messageId]));
    const deliveries: PendingDelivery[] = [];
    for (const sub of this.store.active(now)) {
      const args = sub.arguments;
      if (sub.issuer !== this.issuer || (this.allowedSubjects && !this.allowedSubjects.has(sub.subject)) ||
          !this.argumentsAllowed(sub.subject, args) || !this.chatAllowed(sub.subject, message.chatId) ||
          !args.instances.includes(message.instance) ||
          (args.chat_ids && !args.chat_ids.includes(message.chatId)) ||
          Date.parse(message.timestamp) < sub.createdAt) continue;
      const body = JSON.stringify({ eventId, name: EVENT_NAME, timestamp: message.timestamp, cursor: null,
        data: { instance: message.instance, message_id: message.messageId, chat_id: message.chatId,
          message_type: message.messageType, from_me: false,
          ...(args.include_text && message.text !== undefined && { text: message.text }),
        },
      });
      deliveries.push({ subscriptionId: sub.id, eventId, body });
    }
    this.store.ingest(eventId, deliveries, now);
  }

  start(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => { void this.drain().catch(() => { /* Retry on next tick; no payload logging. */ }); }, 1000);
    this.timer.unref();
  }

  drain(): Promise<void> {
    if (!this.draining) this.draining = this.run().finally(() => { this.draining = undefined; });
    return this.draining;
  }

  private async run(): Promise<void> {
    if (this.closed) return;
    this.store.prune(this.now());
    for (let i = 0; i < 20 && !this.closed; i++) {
      const delivery = this.store.claim(this.now());
      if (!delivery) return;
      const sub = this.store.get(delivery.subscriptionId);
      if (!sub || sub.expiresAt <= this.now() || sub.issuer !== this.issuer ||
          (this.allowedSubjects && !this.allowedSubjects.has(sub.subject)) || !this.argumentsAllowed(sub.subject, sub.arguments)) {
        if (sub) this.store.remove(sub.id);
        continue;
      }
      // A tighter chat policy must also stop previously queued group/broadcast events.
      let data: { chat_id?: unknown; text?: unknown } | undefined;
      try { data = JSON.parse(delivery.body).data; } catch { /* Fail closed for invalid persisted data. */ }
      if (typeof data?.chat_id !== "string" || !this.chatAllowed(sub.subject, data.chat_id) ||
          (data.text !== undefined && !this.policy.eventSettingsFor(sub.subject)?.allowText)) {
        this.store.finish(delivery);
        continue;
      }
      let retry = false;
      try {
        const response = await this.send(sub.url, sub.secret, sub.id, delivery.eventId, delivery.body,
          sub.previousSecret && sub.rotateUntil! > this.now() ? { previousSecret: sub.previousSecret } : {});
        if (response.status === 410) {
          // A callback already in flight must not revoke a later renewal or a
          // newly created subscription that reuses this deterministic ID.
          this.store.removeIfRevision(sub.id, sub.revision);
          this.store.finish(delivery); // A stale 410 still terminates its own attempt.
          continue;
        }
        retry = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
      } catch (err) {
        retry = !(err instanceof CallbackDeliveryError) || ["dns_error", "timeout", "network_error"].includes(err.reason);
      }
      if (retry && delivery.attempts < 7) {
        const delay = Math.min(3600000, 1000 * 2 ** delivery.attempts) * (1 + this.random() * 0.25);
        this.store.retry(delivery, this.now() + Math.ceil(delay));
      } else this.store.finish(delivery);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const pending of this.pending.values()) pending.canceled = true;
    await this.draining;
    this.store.close();
  }
}

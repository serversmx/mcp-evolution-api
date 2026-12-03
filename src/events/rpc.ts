/**
 * MCP Events over the official MCP2 HTTP entry. HTTP authentication, Origin and
 * Host checks run before this module; SDK2 owns wire versions and envelopes.
 * SDK1 still serves stdio and the HTTP path when Events is disabled.
 */
import {
  createMcpHandler,
  isSpecType,
  ProtocolError,
  Server,
  type AuthInfo,
  type McpHandlerRequestOptions,
} from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";

import type { EvolutionConfig } from "../config.js";
import type { EvolutionClient } from "../client.js";
import type { Registry } from "../registry.js";
import { callRegisteredTool, listRegisteredTools, PKG_NAME, PKG_VERSION } from "../server.js";
import { CALLBACK_FAILURE_REASONS } from "./delivery.js";

export interface McpEventPrincipal {
  subject: string;
  issuer: string;
  expiresAt: number;
}

type MaybePromise<T> = T | Promise<T>;
export interface McpEventManager {
  list(principal: McpEventPrincipal): MaybePromise<{ events: unknown[]; nextCursor?: string }>;
  subscribe(principal: McpEventPrincipal, params: Record<string, unknown>): MaybePromise<Record<string, unknown>>;
  unsubscribe(principal: McpEventPrincipal, params: Record<string, unknown>): MaybePromise<Record<string, unknown>>;
}

export interface Mcp2HandlerDeps {
  config: EvolutionConfig;
  client: EvolutionClient;
  registry: Registry;
  events?: McpEventManager;
  /** Receives only authentication verified by the existing HTTP middleware. */
  principalForAuth(auth: AuthInfo): McpEventPrincipal | undefined;
  authorizeTool?: (principal: McpEventPrincipal, name: string, args: Record<string, unknown>) => MaybePromise<void>;
}

const listParams = z.object({ cursor: z.string().optional() });
const subscriptionKey = {
  name: z.string().min(1),
  arguments: z.record(z.unknown()).default({}),
};
const callback = z.object({ mode: z.literal("webhook"), url: z.string().url() });
const subscribeParams = z.object({
  ...subscriptionKey,
  delivery: callback.extend({ secret: z.string().min(1) }),
  cursor: z.string().nullable().optional(),
  ttlMs: z.number().int().positive().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
});
const unsubscribeParams = z.object({ ...subscriptionKey, delivery: callback });
const listResult = z.object({ events: z.array(z.unknown()), nextCursor: z.string().optional() });
const objectResult = z.record(z.unknown());

function validPrincipal(principal: McpEventPrincipal | undefined): principal is McpEventPrincipal {
  return principal !== undefined && typeof principal.subject === "string" && principal.subject.length > 0
    && typeof principal.issuer === "string" && principal.issuer.length > 0
    && Number.isFinite(principal.expiresAt) && principal.expiresAt > Date.now();
}

/**
 * Domain errors expose only their explicitly categorized protocol information.
 * Unexpected exceptions deliberately become a generic internal error.
 */
async function eventResult<T>(operation: () => MaybePromise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    if (error instanceof Error && "code" in error && Number.isInteger(error.code)) {
      throw new ProtocolError(error.code as number, error.message, "data" in error ? error.data : undefined);
    }
    throw new ProtocolError(-32603, "Event operation failed");
  }
}

/** The events/* method of a request, or undefined. Never throws and never consumes the request. */
async function eventsMethod(request: Request): Promise<string | undefined> {
  try {
    let method = request.headers.get("mcp-method");
    if (!method) method = ((await request.clone().json()) as { method?: unknown }).method as string;
    return typeof method === "string" && /^events\/(list|subscribe|unsubscribe)$/.test(method) ? method : undefined;
  } catch { return undefined; }
}

const LOGGED_REASONS: ReadonlySet<string> = new Set(CALLBACK_FAILURE_REASONS);
const MAX_LOGGED_RESPONSE_BYTES = 64 * 1024;

/** Reads at most MAX_LOGGED_RESPONSE_BYTES of a cloned response, then releases the stream. */
async function boundedText(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_LOGGED_RESPONSE_BYTES) return undefined;
      chunks.push(value);
    }
  } finally { void reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * One diagnostic line per events/* call, with no identifiers. Errors are logged here, at the wire,
 * so schema rejections raised by the SDK before any handler runs are recorded too. A successful
 * subscribe is logged by the manager, which knows the requested TTL and whether it renewed.
 * Requests rejected earlier (401/403 at the OAuth guard) only appear in the access log.
 */
async function logEventsOutcome(method: string, response: Response): Promise<void> {
  try {
    const text = await boundedText(response);
    if (text === undefined) return;
    const payloads = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
    const message = JSON.parse(payloads.length ? payloads[payloads.length - 1] : text) as
      { error?: { code?: unknown; data?: { reason?: unknown } } };
    const code = message.error?.code;
    if (typeof code === "number" && Number.isInteger(code)) {
      const reason = message.error?.data?.reason;
      const suffix = code === -32015 && typeof reason === "string" && LOGGED_REASONS.has(reason) ? ` ${reason}` : "";
      console.error(`[${PKG_NAME}] ${method} error ${code}${suffix}`);
    } else if (method !== "events/subscribe") console.error(`[${PKG_NAME}] ${method} ok`);
  } catch { /* logging must never affect the response */ }
}

/** Mount after the existing OAuth guard. Import this module lazily from HTTP. */
export function createMcp2Handler(deps: Mcp2HandlerDeps) {
  const principalFrom = (auth: AuthInfo | undefined): McpEventPrincipal | undefined => {
    if (!auth) return undefined;
    const principal = deps.principalForAuth(auth);
    return validPrincipal(principal) ? principal : undefined;
  };

  const sdk = createMcpHandler(async ({ authInfo, era }) => {
    // The fetch boundary checks first; repeat at dispatch in case the token expired.
    const principal = principalFrom(authInfo);
    if (!principal) throw new ProtocolError(-32600, "Authenticated principal is required");
    const eventCatalog = era === "modern" && deps.events
      ? await eventResult(() => deps.events!.list(principal)) : undefined;
    const eventsAvailable = Boolean(eventCatalog?.events.length);
    const capabilities = { tools: {}, ...(eventsAvailable ? { events: {} } : {}) };
    const server = new Server({ name: PKG_NAME, version: PKG_VERSION }, { capabilities });

    server.setRequestHandler("tools/list", async () => ({
      tools: listRegisteredTools(deps.registry).map((tool) => {
        // The SDK generations use different JSON Schema types. Validate their
        // shared wire object instead of casting SDK1 objects into SDK2 types.
        if (!isSpecType.Tool(tool)) throw new ProtocolError(-32603, "Invalid tool descriptor");
        return tool;
      }),
    }));
    server.setRequestHandler("tools/call", async ({ params }) => {
      // Unknown names are protocol errors; validation and upstream failures remain
      // actionable tool results from the shared implementation.
      if (!deps.registry.byName.has(params.name)) throw new ProtocolError(-32602, "Unknown tool");
      return callRegisteredTool(deps.config, deps.client, deps.registry, params.name, params.arguments,
        deps.authorizeTool ? (name, args) => deps.authorizeTool!(principal, name, args) : undefined);
    });

    if (eventsAvailable && deps.events) {
      const events = deps.events;
      server.setRequestHandler("events/list", { params: listParams, result: listResult }, async ({ cursor }) => {
        // The catalog currently fits in one response and mints no pagination cursor.
        if (cursor !== undefined) throw new ProtocolError(-32602, "Invalid events cursor");
        return eventResult(() => events.list(principal));
      });
      server.setRequestHandler("events/subscribe", { params: subscribeParams, result: objectResult },
        (params) => eventResult(() => events.subscribe(principal, params)));
    }
    if (era === "modern" && deps.events) {
      // A valid owner must still be able to cancel after losing its last instance
      // grant. The manager checks ownership independently from subscription grants.
      const events = deps.events;
      server.setRequestHandler("events/unsubscribe", { params: unsubscribeParams, result: objectResult },
        (params) => eventResult(() => events.unsubscribe(principal, params)));
    }
    return server;
  }, {
    legacy: "stateless",
    responseMode: "auto",
    maxRequestBodySize: deps.config.maxMessageBytes,
  });

  const fetch = async (request: Request, options?: McpHandlerRequestOptions): Promise<Response> => {
    if (!principalFrom(options?.authInfo)) {
      // This is an authentication-layer rejection, before protocol dispatch. The
      // normal HTTP guard supplies OAuth discovery challenges to remote callers.
      return new Response("Authentication required", { status: 401 });
    }
    const method = await eventsMethod(request);
    const response = await sdk.fetch(request, options);
    if (method) void logEventsOutcome(method, response.clone());
    return response;
  };
  return {
    handle: toNodeHandler({ fetch }, { maxRequestBodySize: deps.config.maxMessageBytes }),
    fetch,
    close: sdk.close,
  };
}

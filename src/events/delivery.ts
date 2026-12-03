/** HTTPS callback delivery for MCP Events. Never log callback URLs, bodies or signing keys. */
import { createHmac, randomBytes, randomUUID, timingSafeEqual, X509Certificate } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TIMEOUT_MS = 10_000;

export const CALLBACK_FAILURE_REASONS = [
  "invalid_url", "invalid_secret", "invalid_id", "invalid_options",
  "payload_too_large", "dns_error", "destination_blocked", "timeout",
  "network_error", "response_too_large", "redirect_not_allowed", "challenge_failed",
] as const;
export type CallbackFailureReason = typeof CALLBACK_FAILURE_REASONS[number];

export class CallbackDeliveryError extends Error {
  constructor(public readonly reason: CallbackFailureReason, public readonly status?: number) {
    super(reason);
    this.name = "CallbackDeliveryError";
  }
}

export interface CallbackAddress { address: string; family: number }
export interface DeliveryOptions {
  /** Sign with both keys during a bounded rotation window managed by the subscription store. */
  previousSecret?: string;
  /** May shorten, but cannot increase, the overall DNS + TLS + response deadline. */
  timeoutMs?: number;
  /** Dependency injection for offline tests; all resolved addresses still undergo validation. */
  resolve?: (hostname: string) => Promise<readonly CallbackAddress[]>;
  request?: (options: RequestOptions, response: (message: IncomingMessage) => void) => ClientRequest;
  /** Unix milliseconds; defaults to Date.now. */
  now?: () => number;
}

/** Reject noncanonical base64: Buffer.from alone silently ignores malformed characters. */
function signingKey(secret: string): Buffer {
  if (typeof secret !== "string" || secret.length < 38 || secret.length > 94 ||
      !/^whsec_(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(secret)) {
    throw new CallbackDeliveryError("invalid_secret");
  }
  const encoded = secret.slice(6);
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length < 24 || bytes.length > 64 || bytes.toString("base64") !== encoded) {
    throw new CallbackDeliveryError("invalid_secret");
  }
  return bytes;
}

function callbackUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new CallbackDeliveryError("invalid_url"); }
  // Reject even empty userinfo / fragments, which URL normalizes away.
  const authority = typeof value === "string" ? /^https:\/\/([^/?#]*)/i.exec(value)?.[1] : undefined;
  if (url.protocol !== "https:" || !url.hostname || !authority || authority.includes("@") ||
      value !== value.trim() || value.includes("#") || url.username || url.password) {
    throw new CallbackDeliveryError("invalid_url");
  }
  return url;
}

/** Syntax/key validation only, including before a cached verification is reused. No network I/O. */
export function validateCallback(url: string, secret: string): void {
  callbackUrl(url);
  signingKey(secret);
}

function ipv4Number(address: string): number {
  return address.split(".").reduce((n, component) => n * 256 + Number(component), 0);
}

function ipv4In(address: number, network: string, bits: number): boolean {
  const size = 2 ** (32 - bits);
  return Math.floor(address / size) === Math.floor(ipv4Number(network) / size);
}

function ipv6Number(address: string): bigint {
  let text = address;
  if (text.includes(".")) {
    const colon = text.lastIndexOf(":");
    const v4 = ipv4Number(text.slice(colon + 1));
    text = text.slice(0, colon + 1) + Math.floor(v4 / 65536).toString(16) + ":" + (v4 % 65536).toString(16);
  }
  const [left, right] = text.split("::");
  const head = left ? left.split(":") : [];
  const tail = right ? right.split(":") : [];
  const groups = right === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail];
  return groups.reduce((n, group) => (n << 16n) + BigInt(`0x${group}`), 0n);
}

function ipv6In(address: bigint, network: string, bits: number): boolean {
  const shift = BigInt(128 - bits);
  return (address >> shift) === (ipv6Number(network) >> shift);
}

/** Conservative public-unicast policy; reject transition, documentation and special-purpose ranges. */
function publicAddress(address: string, family: number): boolean {
  if (isIP(address) !== family || address.includes("%")) return false;
  if (family === 4) {
    const n = ipv4Number(address);
    const excluded: [string, number][] = [
      ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
      ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
      ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
      ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
    ];
    return !excluded.some(([network, bits]) => ipv4In(n, network, bits));
  }
  if (family === 6) {
    const n = ipv6Number(address);
    // Only global unicast 2000::/3. This also excludes IPv4-mapped/compatible, NAT64,
    // unspecified, loopback, ULA, link/site-local, multicast and discard-only space.
    return ipv6In(n, "2000::", 3) && ![
      ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
    ].some(([network, bits]) => ipv6In(n, network as string, bits as number));
  }
  return false;
}

function safeId(value: string): void {
  // No periods in the signed ID: Standard Webhooks separates signed components with periods.
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) {
    throw new CallbackDeliveryError("invalid_id");
  }
}

/** One attempt only. Callers own retries, stable event IDs and subscription expiry/authorization. */
export async function sendSignedCallback(
  urlValue: string, secret: string, subscriptionId: string, eventId: string,
  body: string, options: DeliveryOptions = {},
): Promise<{ status: number; body: string }> {
  const url = callbackUrl(urlValue);
  const key = signingKey(secret);
  const previousKey = options.previousSecret === undefined ? undefined : signingKey(options.previousSecret);
  safeId(subscriptionId);
  safeId(eventId);
  if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    throw new CallbackDeliveryError("payload_too_large");
  }
  const timeoutMs = options.timeoutMs ?? MAX_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new CallbackDeliveryError("invalid_options");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const resolve = options.resolve ?? ((name: string) => lookup(name, { all: true, verbatim: true }));
  const request = options.request ?? httpsRequest;
  const payload = Buffer.from(body, "utf8");

  return new Promise((resolveResult, reject) => {
    let settled = false;
    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;
    const fail = (reason: CallbackFailureReason, status?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req?.destroy();
      res?.destroy();
      reject(new CallbackDeliveryError(reason, status));
    };
    const timer = setTimeout(() => fail("timeout"), timeoutMs);
    void (async () => {
      let addresses: readonly CallbackAddress[];
      const literalFamily = isIP(hostname);
      try {
        addresses = literalFamily ? [{ address: hostname, family: literalFamily }] : await resolve(hostname);
      } catch { fail("dns_error"); return; }
      // A late DNS answer must never initiate a request after the deadline.
      if (settled) return;
      if (!addresses.length) { fail("dns_error"); return; }
      // Reject mixed public/private answers rather than allowing address-order selection to bypass policy.
      if (addresses.some(({ address, family }) => !publicAddress(address, family))) {
        fail("destination_blocked"); return;
      }
      const destination = addresses[0];
      const timestamp = Math.floor((options.now ?? Date.now)() / 1000);
      if (!Number.isSafeInteger(timestamp) || timestamp < 0) { fail("invalid_options"); return; }
      const signed = `${eventId}.${timestamp}.`;
      const sign = (value: Buffer) => "v1," + createHmac("sha256", value).update(signed).update(payload).digest("base64");
      const signatures = [sign(key), ...(previousKey ? [sign(previousKey)] : [])].join(" ");
      try {
        req = request({
          protocol: "https:", method: "POST", hostname: destination.address, family: destination.family,
          port: url.port || 443, path: url.pathname + url.search,
          agent: false, rejectUnauthorized: true, maxHeaderSize: 16 * 1024,
          servername: literalFamily ? undefined : hostname,
          checkServerIdentity: (_name, cert) => {
            if (literalFamily !== 6) return checkServerIdentity(hostname, cert);
            // Node 22's IDNA conversion breaks literal IPv6 in the native TLS
            // identity helper. Use the official X509 IP SAN check; TLS still
            // verifies trust and validity first via rejectUnauthorized above.
            try {
              if (Buffer.isBuffer(cert.raw) && new X509Certificate(cert.raw).checkIP(hostname) !== undefined) {
                return undefined;
              }
            } catch { /* An absent or malformed certificate must fail closed. */ }
            return Object.assign(new Error("Certificate IP identity mismatch"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
          },
          headers: {
            "Host": url.host, "Content-Type": "application/json", "Content-Length": payload.length,
            "webhook-id": eventId, "webhook-timestamp": String(timestamp),
            "webhook-signature": signatures, "X-MCP-Subscription-Id": subscriptionId,
          },
        }, (response) => {
          res = response;
          if (settled) { response.destroy(); return; }
          const status = response.statusCode;
          if (!status || status < 100 || status > 599) { fail("network_error"); return; }
          if (status >= 300 && status < 400) { fail("redirect_not_allowed", status); return; }
          const declared = response.headers["content-length"];
          if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > MAX_RESPONSE_BYTES)) {
            fail("response_too_large", status); return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            if (settled) return;
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += bytes.length;
            if (size > MAX_RESPONSE_BYTES) { fail("response_too_large", status); return; }
            chunks.push(bytes);
          });
          response.on("error", () => fail("network_error"));
          response.on("aborted", () => fail("network_error"));
          response.on("end", () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolveResult({ status, body: Buffer.concat(chunks).toString("utf8") });
          });
          response.on("close", () => { if (!response.complete) fail("network_error"); });
        });
        req.on("error", () => fail("network_error"));
        if (settled) { req.destroy(); return; }
        req.end(payload);
      } catch { fail("network_error"); }
    })().catch(() => fail("network_error"));
  });
}

/** A fresh, single-use challenge. Cache successful verification in the subscription manager, not here. */
export async function verifyCallback(
  url: string, secret: string, subscriptionId: string, options: DeliveryOptions = {},
): Promise<void> {
  const challenge = randomBytes(32).toString("base64url");
  const result = await sendSignedCallback(url, secret, subscriptionId, `msg_verification_${randomUUID()}`,
    JSON.stringify({ type: "verification", challenge }), options);
  if (result.status < 200 || result.status >= 300) throw new CallbackDeliveryError("challenge_failed", result.status);
  let echo: unknown;
  try { echo = (JSON.parse(result.body) as { challenge?: unknown } | null)?.challenge; }
  catch { throw new CallbackDeliveryError("challenge_failed", result.status); }
  // Compare fixed-size buffers in constant time, including malformed-length responses.
  const expected = Buffer.from(challenge, "utf8");
  const candidate = typeof echo === "string" ? Buffer.from(echo, "utf8") : Buffer.alloc(0);
  const padded = Buffer.alloc(expected.length);
  candidate.copy(padded, 0, 0, expected.length);
  if (!timingSafeEqual(expected, padded) || candidate.length !== expected.length) {
    throw new CallbackDeliveryError("challenge_failed", result.status);
  }
}

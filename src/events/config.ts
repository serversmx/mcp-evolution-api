import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";

export interface EventsConfig {
  databasePath: string;
  policyFile: string;
  webhookSecretsFile: string;
  defaultTtlMs: number;
  maxSubscriptions: number;
  maxPendingDeliveries: number;
}

export interface EventSettings {
  chatScope: "individual" | "all";
  allowText: boolean;
}

/** No files, sockets, or credentials are created when the feature is disabled. */
export function loadEventsConfig(env: NodeJS.ProcessEnv = process.env): EventsConfig | undefined {
  const enabled = env.MCP_EVENTS_ENABLED?.trim().toLowerCase();
  if (!enabled || enabled === "false") return undefined;
  if (enabled !== "true") throw new Error("MCP_EVENTS_ENABLED must be true or false");
  const path = (key: string): string => {
    const value = env[key]?.trim();
    if (!value || !isAbsolute(value)) throw new Error(`${key} must be an absolute path`);
    return value;
  };
  return {
    databasePath: path("MCP_EVENTS_DATABASE"),
    policyFile: path("MCP_EVENTS_POLICY_FILE"),
    webhookSecretsFile: path("MCP_EVENTS_WEBHOOK_SECRETS_FILE"),
    defaultTtlMs: 60 * 60 * 1000,
    maxSubscriptions: 100,
    maxPendingDeliveries: 10000,
  };
}

const instance = z.string().min(1).max(128).refine((v) => v === v.trim() && !/[\x00-\x1f\x7f]/.test(v));
// Both grants must be explicit. The legacy `instances` field is intentionally rejected:
// a tool grant must never silently become permission to monitor the same account.
const principalSchema = z.object({
  enabled: z.boolean(),
  toolInstances: z.array(instance).max(100),
  eventInstances: z.array(instance).max(100),
  eventChatScope: z.enum(["individual", "all"]).default("individual"),
  allowEventText: z.boolean().default(false),
}).strict();
const policySchema = z.object({
  principals: z.record(principalSchema),
}).strict();
const secretsSchema = z.object({
  instances: z.record(z.string().min(32).max(1024).regex(/^[A-Za-z0-9._~+\/-]+=*$/)),
}).strict();

function privateJson<T>(file: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): T {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024 || (stat.mode & 0o077) !== 0) {
      throw new Error("Invalid private file");
    }
    return schema.parse(JSON.parse(readFileSync(file, "utf8")) as unknown);
  } catch {
    // SyntaxError may quote file contents, filesystem errors include paths, and Zod errors
    // include supplied property names. Do not propagate any of them into startup logs.
    throw new Error("Events configuration file is unavailable or invalid");
  }
}

/** Reload on every access decision, including queued deliveries: revocation fails closed. */
export class EventAccessPolicy {
  constructor(private readonly config: EventsConfig) {
    this.readPolicy();
    this.readSecrets();
  }

  private readPolicy() { return privateJson(this.config.policyFile, policySchema); }
  private readSecrets() { return privateJson(this.config.webhookSecretsFile, secretsSchema); }

  private entryFor(subject: string): z.output<typeof principalSchema> | undefined {
    try {
      const principals = this.readPolicy().principals;
      const entry = Object.hasOwn(principals, subject) ? principals[subject] : undefined;
      return entry?.enabled ? entry : undefined;
    } catch { return undefined; }
  }

  toolInstancesFor(subject: string): string[] {
    return [...new Set(this.entryFor(subject)?.toolInstances ?? [])].sort();
  }

  /** Event grants only; independent of the accounts available to ordinary MCP tools. */
  instancesFor(subject: string): string[] {
    return [...new Set(this.entryFor(subject)?.eventInstances ?? [])].sort();
  }

  /** Compatibility entry point for Events authorization; does not authorize tool calls. */
  permits(subject: string, instances: readonly string[]): boolean {
    const allowed = this.instancesFor(subject);
    return instances.length > 0 && instances.every((name) => allowed.includes(name));
  }

  permitsTools(subject: string, instances: readonly string[]): boolean {
    const allowed = this.toolInstancesFor(subject);
    return instances.length > 0 && instances.every((name) => allowed.includes(name));
  }

  eventSettingsFor(subject: string): EventSettings | undefined {
    const entry = this.entryFor(subject);
    return entry ? { chatScope: entry.eventChatScope, allowText: entry.allowEventText } : undefined;
  }

  secretFor(instanceName: string): string | undefined {
    try {
      const secrets = this.readSecrets().instances;
      return Object.hasOwn(secrets, instanceName) ? secrets[instanceName] : undefined;
    } catch { return undefined; }
  }
}

import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export interface EventArguments { instances: string[]; chat_ids?: string[]; include_text: boolean }
export interface Subscription {
  id: string;
  revision: string;
  subject: string;
  issuer: string;
  arguments: EventArguments;
  url: string;
  secret: string;
  previousSecret?: string;
  rotateUntil?: number;
  createdAt: number;
  expiresAt: number;
}
export interface PendingDelivery { subscriptionId: string; eventId: string; body: string }
export interface Delivery extends PendingDelivery { attempts: number; leaseToken: string }
/** Aggregate state of unexpired subscriptions: counts and epoch milliseconds only, no identifiers. */
export interface StoreHealth { active: number; nextExpiry: number | null; lastRenewal: number | null }
type Row = Record<string, unknown>;

/** SQLite owns atomic ingest/dedup/queue commits. A successful ingress response means durable commit. */
export class EventStore {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly maxPending = 10000) {
    if (path !== ":memory:") {
      const parent = dirname(path);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      if ((statSync(parent).mode & 0o077) !== 0) throw new Error("Events database directory must be private (0700)");
      if (!existsSync(path)) closeSync(openSync(path, "wx", 0o600));
      if (!statSync(path).isFile() || (statSync(path).mode & 0o077) !== 0) {
        throw new Error("Events database must be a private regular file (0600)");
      }
      chmodSync(path, 0o600);
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY, subject TEXT NOT NULL, issuer TEXT NOT NULL,
        arguments_json TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL,
        previous_secret TEXT, rotate_until INTEGER, created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, revision TEXT NOT NULL DEFAULT '', updated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt INTEGER NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0, lease_token TEXT,
        PRIMARY KEY(subscription_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(next_attempt,lease_until);
      CREATE TABLE IF NOT EXISTS seen (event_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS seen_expiration ON seen(expires_at);
    `);
    // Additive migration for existing databases. A random token, rather than a
    // counter, also distinguishes deletion/recreation of the same subscription ID.
    this.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(subscriptions)").all();
      if (!columns.some((column) => column.name === "revision")) {
        this.db.exec("ALTER TABLE subscriptions ADD COLUMN revision TEXT NOT NULL DEFAULT ''");
      }
      // Nullable, so an older release can still insert rows after a rollback. A row that predates the
      // column reports its creation time as its last renewal until it is saved again.
      if (!columns.some((column) => column.name === "updated_at")) {
        this.db.exec("ALTER TABLE subscriptions ADD COLUMN updated_at INTEGER");
      }
      const legacy = this.db.prepare("SELECT id FROM subscriptions WHERE revision=''").all();
      const backfill = this.db.prepare("UPDATE subscriptions SET revision=? WHERE id=? AND revision=''");
      for (const row of legacy) backfill.run(randomUUID(), String(row.id));
    });
  }

  close(): void { this.db.close(); }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private decode(row: Row): Subscription {
    return {
      id: String(row.id), revision: String(row.revision), subject: String(row.subject), issuer: String(row.issuer),
      arguments: JSON.parse(String(row.arguments_json)) as EventArguments,
      url: String(row.url), secret: String(row.secret),
      ...(typeof row.previous_secret === "string" ? { previousSecret: row.previous_secret } : {}),
      ...(typeof row.rotate_until === "number" ? { rotateUntil: row.rotate_until } : {}),
      createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
    };
  }

  get(id: string): Subscription | undefined {
    const row = this.db.prepare("SELECT * FROM subscriptions WHERE id=?").get(id);
    return row && this.decode(row);
  }

  active(now: number): Subscription[] {
    return this.db.prepare("SELECT * FROM subscriptions WHERE expires_at>?").all(now).map((r) => this.decode(r));
  }

  save(subscription: Omit<Subscription, "revision">, maxPerPrincipal: number, now = Date.now()): void {
    this.transaction(() => {
      const old = this.get(subscription.id);
      if (!old) {
        const count = this.db.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE subject=? AND issuer=?")
          .get(subscription.subject, subscription.issuer)!;
        if (Number(count.n) >= maxPerPrincipal) throw new Error("subscription_capacity");
      }
      this.db.prepare(`INSERT INTO subscriptions
        (id,subject,issuer,arguments_json,url,secret,previous_secret,rotate_until,created_at,expires_at,revision,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        secret=excluded.secret, previous_secret=excluded.previous_secret,
        rotate_until=excluded.rotate_until, expires_at=excluded.expires_at, revision=excluded.revision,
        updated_at=excluded.updated_at`).run(
        subscription.id, subscription.subject, subscription.issuer, JSON.stringify(subscription.arguments),
        subscription.url, subscription.secret, subscription.previousSecret ?? null,
        subscription.rotateUntil ?? null, subscription.createdAt, subscription.expiresAt, randomUUID(), now,
      );
    });
  }

  /** Aggregates over unexpired subscriptions only; never returns IDs, subjects, arguments or URLs. */
  health(now: number): StoreHealth {
    const row = this.db.prepare(`SELECT COUNT(*) AS n, MIN(expires_at) AS next,
      MAX(COALESCE(updated_at, created_at)) AS last FROM subscriptions WHERE expires_at>?`).get(now)!;
    return {
      active: Number(row.n),
      nextExpiry: row.next === null ? null : Number(row.next),
      lastRenewal: row.last === null ? null : Number(row.last),
    };
  }

  remove(id: string): void { this.db.prepare("DELETE FROM subscriptions WHERE id=?").run(id); }

  removeIfRevision(id: string, revision: string): boolean {
    return Number(this.db.prepare("DELETE FROM subscriptions WHERE id=? AND revision=?").run(id, revision).changes) > 0;
  }

  prune(now: number): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM subscriptions WHERE expires_at<=?").run(now);
      this.db.prepare("DELETE FROM seen WHERE expires_at<=?").run(now);
      this.db.prepare("UPDATE subscriptions SET previous_secret=NULL,rotate_until=NULL WHERE rotate_until<=?").run(now);
    });
  }

  ingest(eventId: string, deliveries: PendingDelivery[], now: number): boolean {
    return this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM seen WHERE event_id=?").get(eventId)) return false;
      const count = this.db.prepare("SELECT COUNT(*) AS n FROM deliveries").get()!;
      const seen = this.db.prepare("SELECT COUNT(*) AS n FROM seen").get()!;
      if (Number(count.n) + deliveries.length > this.maxPending || Number(seen.n) >= 100000) {
        throw new Error("delivery_capacity");
      }
      this.db.prepare("INSERT INTO seen(event_id,expires_at) VALUES (?,?)").run(eventId, now + 86400000);
      const insert = this.db.prepare(`INSERT OR IGNORE INTO deliveries(subscription_id,event_id,body,next_attempt)
        SELECT id,?,?,? FROM subscriptions WHERE id=? AND expires_at>?`);
      for (const d of deliveries) insert.run(d.eventId, d.body, now, d.subscriptionId, now);
      return true;
    });
  }

  claim(now: number): Delivery | undefined {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT d.* FROM deliveries d JOIN subscriptions s ON s.id=d.subscription_id
        WHERE d.next_attempt<=? AND d.lease_until<=? AND s.expires_at>?
        ORDER BY d.next_attempt LIMIT 1`).get(now, now, now);
      if (!row) return undefined;
      const token = randomUUID();
      this.db.prepare(`UPDATE deliveries SET lease_until=?,lease_token=? WHERE subscription_id=? AND event_id=?`)
        .run(now + 60000, token, String(row.subscription_id), String(row.event_id));
      return { subscriptionId: String(row.subscription_id), eventId: String(row.event_id),
        body: String(row.body), attempts: Number(row.attempts), leaseToken: token };
    });
  }

  finish(delivery: Delivery): void {
    this.db.prepare("DELETE FROM deliveries WHERE subscription_id=? AND event_id=? AND lease_token=?")
      .run(delivery.subscriptionId, delivery.eventId, delivery.leaseToken);
  }

  retry(delivery: Delivery, nextAttempt: number): void {
    this.db.prepare(`UPDATE deliveries SET attempts=attempts+1,next_attempt=?,lease_until=0,lease_token=NULL
      WHERE subscription_id=? AND event_id=? AND lease_token=?`)
      .run(nextAttempt, delivery.subscriptionId, delivery.eventId, delivery.leaseToken);
  }

  counts(): { subscriptions: number; pending: number; seen: number } {
    return {
      subscriptions: Number(this.db.prepare("SELECT COUNT(*) AS n FROM subscriptions").get()!.n),
      pending: Number(this.db.prepare("SELECT COUNT(*) AS n FROM deliveries").get()!.n),
      seen: Number(this.db.prepare("SELECT COUNT(*) AS n FROM seen").get()!.n),
    };
  }
}

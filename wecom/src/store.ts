import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const minute = 60_000;
export const hour = 60 * minute;
export const day = 24 * hour;

export interface ReplyTarget {
  id: string;
  conversation: string;
  reqId: string;
  received: number;
  used: number;
}

export interface InboxRow {
  id: string;
  conversation: string;
  lane: "message" | "action";
  payload: string;
  ready: string | null;
  attempts: number;
  next: number;
  received: number;
}

export class Store {
  db: DatabaseSync;
  account: string;

  constructor(dir: string, account: string) {
    this.account = account;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const path = join(dir, "state.db");
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS records (
        account TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (account, kind, key)
      );
      CREATE TABLE IF NOT EXISTS inbox (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, id TEXT NOT NULL,
        conversation TEXT NOT NULL, lane TEXT NOT NULL, payload TEXT, ready TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL DEFAULT 0,
        received INTEGER NOT NULL, done INTEGER, UNIQUE (account, id)
      );
      CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(account, lane, conversation, sequence) WHERE done IS NULL;
      CREATE TABLE IF NOT EXISTS replies (
        account TEXT NOT NULL, id TEXT NOT NULL, conversation TEXT NOT NULL, reqId TEXT NOT NULL,
        received INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account, id)
      );
      CREATE INDEX IF NOT EXISTS reply_recent ON replies(account, conversation, used, received);
      CREATE TABLE IF NOT EXISTS limits (
        id INTEGER PRIMARY KEY, account TEXT NOT NULL, scope TEXT NOT NULL, at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS limits_recent ON limits(account, scope, at);
    `);
    this.prune();
  }

  transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  prune() {
    const now = Date.now();
    this.db.prepare("DELETE FROM inbox WHERE account = ? AND done < ?").run(this.account, now - 7 * day);
    this.db.prepare("DELETE FROM replies WHERE account = ? AND received <= ?").run(this.account, now - day);
    this.db.prepare("DELETE FROM limits WHERE account = ? AND at <= ?").run(this.account, now - hour);
    this.db.prepare("DELETE FROM records WHERE account = ? AND kind = 'click-window' AND json_extract(value, '$.received') < ?")
      .run(this.account, now - day);
  }

  get<T>(kind: string, key: string): T | undefined {
    const row = this.db.prepare("SELECT value FROM records WHERE account = ? AND kind = ? AND key = ?")
      .get(this.account, kind, key);
    return row && JSON.parse(row.value as string) as T;
  }

  list<T>(kind: string): T[] {
    return this.db.prepare("SELECT value FROM records WHERE account = ? AND kind = ?").all(this.account, kind)
      .map(row => JSON.parse(row.value as string) as T);
  }

  set(kind: string, key: string, value: unknown) {
    this.db.prepare(`INSERT INTO records VALUES (?, ?, ?, ?)
      ON CONFLICT(account, kind, key) DO UPDATE SET value = excluded.value`)
      .run(this.account, kind, key, JSON.stringify(value));
  }

  delete(kind: string, key: string) {
    this.db.prepare("DELETE FROM records WHERE account = ? AND kind = ? AND key = ?").run(this.account, kind, key);
  }

  receive(row: Pick<InboxRow, "id" | "conversation" | "lane" | "received">, payload: unknown) {
    return !!this.db.prepare(`INSERT OR IGNORE INTO inbox (account,id,conversation,lane,received,payload)
      VALUES (?, ?, ?, ?, ?, ?)`).run(this.account, row.id, row.conversation, row.lane, row.received,
      JSON.stringify(payload)).changes;
  }

  pending() {
    return this.db.prepare("SELECT * FROM inbox WHERE account = ? AND done IS NULL ORDER BY sequence")
      .all(this.account) as unknown as InboxRow[];
  }

  head(lane: InboxRow["lane"], conversation: string) {
    return this.db.prepare(`SELECT * FROM inbox WHERE account = ? AND lane = ? AND conversation = ? AND done IS NULL
      ORDER BY sequence LIMIT 1`).get(this.account, lane, conversation) as unknown as InboxRow | undefined;
  }

  ready(id: string, value: unknown) {
    this.db.prepare("UPDATE inbox SET ready = ?, payload = NULL WHERE account = ? AND id = ?")
      .run(JSON.stringify(value), this.account, id);
  }

  done(id: string) {
    this.db.prepare("UPDATE inbox SET done = ?, payload = NULL, ready = NULL WHERE account = ? AND id = ?")
      .run(Date.now(), this.account, id);
  }

  retry(id: string, attempts: number, next: number) {
    this.db.prepare("UPDATE inbox SET attempts = ?, next = ? WHERE account = ? AND id = ?")
      .run(attempts, next, this.account, id);
  }

  newReply(target: Omit<ReplyTarget, "used">) {
    this.db.prepare("INSERT INTO replies(account,id,conversation,reqId,received) VALUES (?, ?, ?, ?, ?)")
      .run(this.account, target.id, target.conversation, target.reqId, target.received);
  }

  findReply(conversation: string, id?: string): ReplyTarget | undefined {
    const current = [this.account, conversation, Date.now() - day] as const;
    const sql = "SELECT * FROM replies WHERE account = ? AND conversation = ? AND received > ? AND used = 0";
    const row = id ? this.db.prepare(`${sql} AND id = ?`).get(...current, id)
      : this.db.prepare(`${sql} ORDER BY received DESC, rowid DESC LIMIT 1`).get(...current);
    return row as unknown as ReplyTarget | undefined;
  }

  useReply(id: string, used: boolean) {
    this.db.prepare("UPDATE replies SET used = ? WHERE account = ? AND id = ?").run(Number(used), this.account, id);
  }

  reserve(scope: string, perMinute: number, perHour: number, reserveFinal: boolean) {
    return this.transaction(() => {
      const now = Date.now();
      const times = this.db.prepare("SELECT at FROM limits WHERE account = ? AND scope = ? AND at > ? ORDER BY at")
        .all(this.account, scope, now - hour).map(row => Number(row.at));
      const delay = (window: number, limit: number) => {
        const cap = limit - Number(reserveFinal);
        if (cap <= 0) return window;
        const recent = times.filter(at => at > now - window);
        return recent.length >= cap ? recent[recent.length - cap] + window - now : 0;
      };
      const wait = Math.max(delay(minute, perMinute), delay(hour, perHour));
      if (wait > 0) return { wait, ticket: undefined };
      const { lastInsertRowid } = this.db.prepare("INSERT INTO limits(account,scope,at) VALUES (?, ?, ?)")
        .run(this.account, scope, now);
      return { wait: 0, ticket: Number(lastInsertRowid) };
    });
  }

  refund(ticket: number) {
    this.db.prepare("DELETE FROM limits WHERE id = ? AND account = ?").run(ticket, this.account);
  }
}

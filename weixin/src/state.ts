import { chmodSync, closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { WireMessage } from "./api.ts";
import { ensureDir, weixinDir } from "./config.ts";
import type { Button } from "./contract.ts";

const weekMs = 7 * 86_400_000;

function openPrivateDatabase(path: string): DatabaseSync {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  chmodSync(path, 0o600);
  return new DatabaseSync(path);
}

export function acquireLock(dataDir: string): () => void {
  const db = openPrivateDatabase(join(ensureDir(weixinDir(dataDir)), "lock"));
  // SQLite 的进程锁会由操作系统释放。保留文件，避免两个进程锁住不同 inode。
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    throw error;
  }
  return () => db.close();
}

export interface Conversation {
  conversation: string;
  context_token: string | null;
  received_at: number;
  inbound_id: string;
  sent_count: number;
  cooldown: "rate-limited" | "window-closed" | null;
  cooldown_until: number;
  rate_count: number;
  choice_high_water: number;
}

export interface Choice extends Button {
  number: number;
  part: number;
}

export interface SendPart {
  clientId: string;
  status?: "unknown" | "ok";
  id?: string;
  text?: string;
  visibleAt?: number;
  fileHash?: string;
}

export interface Outbox {
  key: string;
  conversation: string;
  hash: string;
  choices: Choice[];
  answered: boolean;
  parts: SendPart[];
}

interface Pending {
  ordinal: number;
  key: string;
  raw: string;
  received_at: number;
  observed: number;
}

export class State {
  db: DatabaseSync;

  constructor(dataDir: string) {
    this.db = openPrivateDatabase(join(ensureDir(weixinDir(dataDir)), "state.db"));
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 2000;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS cursor (account TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox (
          ordinal INTEGER PRIMARY KEY, account TEXT NOT NULL, key TEXT NOT NULL,
          raw TEXT, received_at INTEGER NOT NULL, observed INTEGER NOT NULL DEFAULT 0, UNIQUE(account, key)
        );
        CREATE INDEX IF NOT EXISTS inbox_order ON inbox(account, ordinal);
        CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(account, ordinal) WHERE raw IS NOT NULL;
        CREATE TABLE IF NOT EXISTS conversation (
          account TEXT NOT NULL, conversation TEXT NOT NULL, context_token TEXT,
          received_at INTEGER NOT NULL, inbound_id TEXT NOT NULL, sent_count INTEGER NOT NULL DEFAULT 0,
          cooldown TEXT, cooldown_until INTEGER NOT NULL DEFAULT 0, rate_count INTEGER NOT NULL DEFAULT 0,
          choice_high_water INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(account, conversation)
        );
        CREATE TABLE IF NOT EXISTS outbox (
          account TEXT NOT NULL, key TEXT NOT NULL, conversation TEXT NOT NULL, record TEXT NOT NULL,
          updated_at INTEGER NOT NULL, PRIMARY KEY(account, key)
        );
        CREATE INDEX IF NOT EXISTS outbox_conversation ON outbox(account, conversation);
        CREATE INDEX IF NOT EXISTS outbox_expiry ON outbox(updated_at);
        CREATE TABLE IF NOT EXISTS trial_push (
          account TEXT NOT NULL, conversation TEXT NOT NULL, inbound_id TEXT NOT NULL, delay INTEGER NOT NULL,
          PRIMARY KEY(account, conversation, inbound_id, delay)
        );
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  get<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...values) as T | undefined;
  }

  all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...values) as T[];
  }

  run(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).run(...values);
  }

  transaction(fn: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  cursor(account: string): string {
    return this.get<{ value: string }>("SELECT value FROM cursor WHERE account=?", account)?.value ?? "";
  }

  storeBatch(account: string, batch: { key: string; message: WireMessage }[], cursor: string | undefined, now: number): void {
    if (!batch.length && !cursor) return;
    this.transaction(() => {
      const insert = this.db.prepare("INSERT OR IGNORE INTO inbox(account,key,raw,received_at) VALUES (?,?,?,?)");
      for (const { key, message } of batch) insert.run(account, key, JSON.stringify(message), now);
      if (cursor) this.run("INSERT INTO cursor VALUES (?,?) ON CONFLICT(account) DO UPDATE SET value=excluded.value", account, cursor);
    });
  }

  pending(account: string): Pending | undefined {
    return this.get("SELECT ordinal,key,raw,received_at,observed FROM inbox WHERE account=? AND raw IS NOT NULL ORDER BY ordinal LIMIT 1", account);
  }

  observe(account: string, row: Pending, conversation: string, token?: string): void {
    if (row.observed) return;
    this.transaction(() => {
      this.run(`
        INSERT INTO conversation(account,conversation,context_token,received_at,inbound_id) VALUES (?,?,?,?,?)
        ON CONFLICT(account,conversation) DO UPDATE SET
          received_at=excluded.received_at, inbound_id=excluded.inbound_id,
          sent_count=CASE WHEN excluded.context_token IS NOT NULL AND excluded.context_token IS NOT context_token THEN 0 ELSE sent_count END,
          context_token=coalesce(excluded.context_token,context_token),
          cooldown=NULL, cooldown_until=0, rate_count=0
      `, account, conversation, token || null, row.received_at, row.key);
      this.run("UPDATE inbox SET observed=1 WHERE ordinal=?", row.ordinal);
      this.run("DELETE FROM trial_push WHERE account=? AND conversation=? AND inbound_id<>?", account, conversation, row.key);
    });
    row.observed = 1;
  }

  finish(account: string, ordinal: number, choiceKey?: string): void {
    this.transaction(() => {
      if (choiceKey) {
        const choice = this.getOutbox(account, choiceKey);
        if (choice) {
          this.noteVisibleChoices(account, choice);
          choice.answered = true;
          this.updateOutbox(account, choice);
        }
      }
      this.run("UPDATE inbox SET raw=NULL WHERE ordinal=?", ordinal);
      this.run(`DELETE FROM inbox WHERE ordinal=(
        SELECT ordinal FROM inbox WHERE account=? AND raw IS NULL ORDER BY ordinal DESC LIMIT 1 OFFSET 10000
      )`, account);
    });
  }

  conversation(account: string, conversation: string): Conversation | undefined {
    return this.get("SELECT * FROM conversation WHERE account=? AND conversation=?", account, conversation);
  }

  conversations(account: string): Conversation[] {
    return this.all("SELECT * FROM conversation WHERE account=? ORDER BY received_at DESC", account);
  }

  setCooldown(account: string, conversation: Conversation, kind: "rate-limited" | "window-closed", until: number): void {
    this.run(`UPDATE conversation SET cooldown=?, cooldown_until=?, rate_count=rate_count+?
      WHERE account=? AND conversation=? AND inbound_id=?`, kind, until, kind === "rate-limited" ? 1 : 0,
    account, conversation.conversation, conversation.inbound_id);
  }

  countSend(account: string, conversation: string, token: string): void {
    this.run(`UPDATE conversation SET sent_count=sent_count+1, cooldown=NULL, cooldown_until=0, rate_count=0
      WHERE account=? AND conversation=? AND context_token=?`, account, conversation, token);
  }

  getOutbox(account: string, key: string): Outbox | undefined {
    const row = this.get<{ record: string }>("SELECT record FROM outbox WHERE account=? AND key=?", account, key);
    return row ? JSON.parse(row.record) : undefined;
  }

  saveOutbox(account: string, record: Outbox, now: number): void {
    if (record.choices.length && !record.answered) record.answered = this.getOutbox(account, record.key)?.answered ?? false;
    this.run(`INSERT INTO outbox VALUES (?,?,?,?,?) ON CONFLICT(account,key)
      DO UPDATE SET record=excluded.record, updated_at=excluded.updated_at`, account, record.key, record.conversation, JSON.stringify(record), now);
  }

  updateOutbox(account: string, record: Outbox): void {
    this.run("UPDATE outbox SET record=? WHERE account=? AND key=?", JSON.stringify(record), account, record.key);
  }

  pruneOutbox(now: number, choiceTtl: number): void {
    this.run("DELETE FROM outbox WHERE updated_at<?", now - Math.max(weekMs, choiceTtl));
  }

  outboxFor(account: string, conversation: string, includeAnswered = false): Outbox[] {
    return this.all<{ record: string }>(`
      SELECT record FROM outbox WHERE account=? AND conversation=?
        AND (? OR (json_array_length(record,'$.choices')>0 AND NOT json_extract(record,'$.answered')))
      ORDER BY rowid
    `, account, conversation, Number(includeAnswered))
      .map(({ record }) => JSON.parse(record));
  }

  resetChoiceNumbers(account: string, conversation: string): void {
    this.run("UPDATE conversation SET choice_high_water=0 WHERE account=? AND conversation=?", account, conversation);
  }

  noteVisibleChoices(account: string, record: Outbox): void {
    const high = record.choices.reduce((max, choice) => record.parts[choice.part]?.visibleAt !== undefined
      ? Math.max(max, choice.number) : max, 0);
    if (high) this.run(`UPDATE conversation SET choice_high_water=max(choice_high_water,?)
      WHERE account=? AND conversation=?`, high, account, record.conversation);
  }

  claimPush(account: string, conversation: Conversation, delay: number): boolean {
    return !!this.run("INSERT OR IGNORE INTO trial_push VALUES (?,?,?,?)",
      account, conversation.conversation, conversation.inbound_id, delay).changes;
  }

  pushed(account: string, conversation: Conversation): number[] {
    return this.all<{ delay: number }>(`SELECT delay FROM trial_push WHERE account=? AND conversation=? AND inbound_id=?`,
      account, conversation.conversation, conversation.inbound_id).map(({ delay }) => delay);
  }
}

export function activeChoices(record: Outbox, now: number, ttl: number): Choice[] {
  if (record.answered) return [];
  return record.choices.filter((choice) => {
    const visibleAt = record.parts[choice.part]?.visibleAt;
    return visibleAt !== undefined && now - visibleAt < ttl;
  });
}

import { fail as invariantFailure } from "node:assert/strict";
import { lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Incoming } from "./inbound.ts";
import type { Attachment, InboundAction, InboundMessage, RenderedMessage } from "./types.ts";

export type Part = { render: RenderedMessage } | { attachment: Attachment };
export interface SendPlan {
  conversation: string;
  replyTo?: string;
  inThread: boolean;
  urgent: boolean;
  partial?: boolean;
  parts: Part[];
}

export interface PartState {
  message_id: string | null;
  msg_type: string | null;
  unknown_at: number | null;
  plain: number;
  direct: number;
  upload: string | null;
}

export type Spooled = { kind: "message"; payload: Incoming } | { kind: "action"; payload: InboundAction };
export interface SpoolRow {
  seq: number;
  conversation: string;
  kind: Spooled["kind"];
  payload: string;
  prepared: string | null;
  attempts: number;
  due: number;
}

interface Recent {
  platformId: string;
  senderId: string;
  isGroup: number;
}

const WEEK = 7 * 24 * 60 * 60 * 1_000;

export class Store {
  readonly db: DatabaseSync;
  readonly account: string;
  private readonly filesDir: string;

  constructor(dataDir: string, account: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.filesDir = join(dataDir, "files");
    this.clearPartials();
    this.account = account;
    this.db = new DatabaseSync(join(dataDir, "feishu.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 1000;
      CREATE TABLE IF NOT EXISTS spool (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        account TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, conversation TEXT NOT NULL,
        payload TEXT NOT NULL, prepared TEXT, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL,
        done INTEGER, UNIQUE(account, kind, id)
      );
      CREATE INDEX IF NOT EXISTS spool_pending ON spool(account, conversation, seq) WHERE done IS NULL;
      CREATE TABLE IF NOT EXISTS recent (
        account TEXT NOT NULL, conversation TEXT NOT NULL, platformId TEXT NOT NULL,
        senderId TEXT NOT NULL, isGroup INTEGER NOT NULL, seq INTEGER NOT NULL,
        PRIMARY KEY(account, conversation)
      );
      CREATE TABLE IF NOT EXISTS sends (
        account TEXT NOT NULL, send_key TEXT NOT NULL, plan TEXT NOT NULL, urgent_done INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(account, send_key)
      );
      CREATE TABLE IF NOT EXISTS parts (
        account TEXT NOT NULL, send_key TEXT NOT NULL, part INTEGER NOT NULL, message_id TEXT,
        msg_type TEXT, unknown_at INTEGER, plain INTEGER NOT NULL DEFAULT 0,
        direct INTEGER NOT NULL DEFAULT 0, upload TEXT,
        PRIMARY KEY(account, send_key, part)
      );
      CREATE INDEX IF NOT EXISTS parts_message ON parts(account, message_id) WHERE message_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS edits (
        account TEXT NOT NULL, message_id TEXT NOT NULL, count INTEGER NOT NULL,
        PRIMARY KEY(account, message_id)
      );
    `);
    if (this.db.prepare("PRAGMA table_info(edits)").all().some(column => column.name === "uncertain")) {
      this.db.exec("ALTER TABLE edits DROP COLUMN uncertain");
    }
  }

  enqueue(event: Spooled, now: number): void {
    const message = event.kind === "message" ? event.payload.message : event.payload;
    this.db.prepare(`
      INSERT INTO spool(account, kind, id, conversation, payload, due) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(account, kind, id) DO NOTHING
    `).run(this.account, event.kind, message.id, message.conversation, JSON.stringify(event.payload), now);
  }

  heads(): SpoolRow[] {
    return this.db.prepare(`
      SELECT s.* FROM spool s
      WHERE s.account = ? AND s.done IS NULL AND NOT EXISTS (
        SELECT 1 FROM spool earlier WHERE earlier.account = s.account AND earlier.conversation = s.conversation
          AND earlier.done IS NULL AND earlier.seq < s.seq
      )
      ORDER BY s.seq
    `).all(this.account) as unknown as SpoolRow[];
  }

  prepare(seq: number, message: InboundMessage): void {
    this.db.prepare("UPDATE spool SET prepared=? WHERE seq=?").run(JSON.stringify(message), seq);
  }

  remember(seq: number, incoming: Incoming): void {
    const { conversation, sender, isGroup } = incoming.message;
    this.db.prepare(`
      INSERT INTO recent(account, conversation, platformId, senderId, isGroup, seq) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(account, conversation) DO UPDATE SET platformId=excluded.platformId, senderId=excluded.senderId,
        isGroup=excluded.isGroup, seq=excluded.seq WHERE recent.seq < excluded.seq
    `).run(this.account, conversation, incoming.platformId, sender.id, Number(isGroup), seq);
  }

  recent(conversation: string): Recent | undefined {
    return this.db.prepare("SELECT platformId, senderId, isGroup FROM recent WHERE account=? AND conversation=?")
      .get(this.account, conversation) as unknown as Recent | undefined;
  }

  done(seq: number, now: number): void {
    this.db.prepare("UPDATE spool SET done=?, payload='', prepared=NULL WHERE seq=?").run(now, seq);
  }

  retry(seq: number, due: number): void {
    this.db.prepare("UPDATE spool SET attempts=attempts+1, due=? WHERE seq=?").run(due, seq);
  }

  prune(now: number): void {
    const expired = this.db.prepare("SELECT seq, kind FROM spool WHERE account=? AND done <= ?").all(this.account, now - WEEK);
    const forget = this.db.prepare("DELETE FROM spool WHERE seq=?");
    for (const { seq, kind } of expired) {
      if (kind === "message") {
        const dir = join(this.filesDir, String(seq));
        if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
          for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
          rmdirSync(dir);
        }
      }
      // Retain the delivery record if filesystem cleanup fails, so the next pass can retry.
      forget.run(seq);
    }
  }

  private clearPartials(): void {
    if (!lstatSync(this.filesDir, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const entry of readdirSync(this.filesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
      const dir = join(this.filesDir, entry.name);
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (/^\.\d+\.partial$/.test(file.name) && (file.isFile() || file.isSymbolicLink())) {
          unlinkSync(join(dir, file.name));
        }
      }
    }
  }

  plan(key: string): SendPlan | undefined {
    const row = this.db.prepare("SELECT plan FROM sends WHERE account=? AND send_key=?").get(this.account, key);
    return row && JSON.parse(String(row.plan)) as SendPlan;
  }

  savePlan(key: string, plan: SendPlan): SendPlan {
    this.db.prepare("INSERT OR IGNORE INTO sends(account, send_key, plan) VALUES (?, ?, ?)")
      .run(this.account, key, JSON.stringify(plan));
    return (this.plan(key) ?? invariantFailure("Expected this.plan"));
  }

  sentType(messageId: string): string | undefined {
    const row = this.db.prepare("SELECT msg_type FROM parts WHERE account=? AND message_id=?").get(this.account, messageId);
    return row ? String(row.msg_type) : undefined;
  }

  part(key: string, index: number): PartState {
    this.db.prepare("INSERT OR IGNORE INTO parts(account, send_key, part) VALUES (?, ?, ?)").run(this.account, key, index);
    return this.db.prepare("SELECT * FROM parts WHERE account=? AND send_key=? AND part=?")
      .get(this.account, key, index) as unknown as PartState;
  }

  updatePart(key: string, index: number, update: Partial<PartState>): void {
    const entries = Object.entries(update);
    this.db.prepare(`UPDATE parts SET ${entries.map(([name]) => `${name}=?`).join(", ")} WHERE account=? AND send_key=? AND part=?`)
      .run(...entries.map(([, value]) => value), this.account, key, index);
  }

  claimUrgent(key: string): boolean {
    return this.db.prepare("UPDATE sends SET urgent_done=1 WHERE account=? AND send_key=? AND urgent_done=0")
      .run(this.account, key).changes !== 0;
  }

  editCount(id: string): number {
    const row = this.db.prepare("SELECT count FROM edits WHERE account=? AND message_id=?").get(this.account, id);
    return Number(row?.count ?? 0);
  }

  countEdit(id: string): void {
    this.db.prepare(`
      INSERT INTO edits VALUES (?, ?, 1) ON CONFLICT(account, message_id)
      DO UPDATE SET count=count+1
    `).run(this.account, id);
  }
}

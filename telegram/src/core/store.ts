import { fail as invariantFailure } from "node:assert/strict";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Piece } from "./outbound.ts";

const day = 86_400_000;

export class StateStoreError extends Error {
  constructor() {
    super("打不开 Telegram 状态库。请确认通道状态目录可写，然后重启通道。");
  }
}

export interface Cursor {
  offset: number | null;
  seen: number;
}

export interface SentMessage {
  id: string;
  kind: "text" | "rich" | "media";
  keyboard: boolean;
}

export interface LedgerPiece {
  piece: Piece;
  state: "pending" | "in-flight" | "unknown" | "sent";
  sent?: SentMessage;
}

export class Store {
  private readonly db: DatabaseSync;
  private lastCleanup = 0;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const path = join(stateDir, "state.sqlite");
    closeSync(openSync(path, "a", 0o600));
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 250;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS cursors (
        bot TEXT PRIMARY KEY, offset INTEGER, seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS callback_buttons (
        number INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT NOT NULL, button TEXT NOT NULL,
        UNIQUE (bot, button)
      );
      CREATE TABLE IF NOT EXISTS send_ledger (
        bot TEXT NOT NULL, conversation TEXT NOT NULL, key TEXT NOT NULL,
        pieces TEXT NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY (bot, conversation, key)
      );
      CREATE INDEX IF NOT EXISTS send_ledger_touched ON send_ledger (touched);
      CREATE TABLE IF NOT EXISTS message_groups (
        bot TEXT NOT NULL, conversation TEXT NOT NULL, root TEXT NOT NULL, messages TEXT NOT NULL,
        touched INTEGER NOT NULL, PRIMARY KEY (bot, conversation, root)
      );
      CREATE INDEX IF NOT EXISTS message_groups_touched ON message_groups (touched);
    `);
  }

  close() {
    this.db.close();
  }

  cursor(bot: string): Cursor | undefined {
    return this.db.prepare("SELECT offset, seen FROM cursors WHERE bot = ?").get(bot) as Cursor | undefined;
  }

  saveCursor(bot: string, cursor: Cursor) {
    this.db.prepare(`INSERT INTO cursors (bot, offset, seen) VALUES (?, ?, ?)
      ON CONFLICT (bot) DO UPDATE SET offset = excluded.offset, seen = excluded.seen`)
      .run(bot, cursor.offset, cursor.seen);
  }

  encodeButton(bot: string, id: string): string {
    if (/^[A-Za-z0-9_.-]{1,62}$/.test(id)) return `p:${id}`;
    const button = JSON.stringify(id);
    this.db.prepare("INSERT OR IGNORE INTO callback_buttons (bot, button) VALUES (?, ?)").run(bot, button);
    const row = this.db.prepare("SELECT number FROM callback_buttons WHERE bot = ? AND button = ?").get(bot, button) ?? invariantFailure("Expected this.db.prepare");
    return `m:${Number(row.number).toString(36)}`;
  }

  decodeButton(bot: string, data: string | undefined): string | undefined {
    if (!data) return;
    if (/^p:[A-Za-z0-9_.-]{1,62}$/.test(data)) return data.slice(2);
    if (!/^m:[1-9a-z][0-9a-z]{0,10}$/.test(data)) return;
    const number = Number.parseInt(data.slice(2), 36);
    if (!Number.isSafeInteger(number)) return;
    const button = this.db.prepare("SELECT button FROM callback_buttons WHERE bot = ? AND number = ?")
      .get(bot, number)?.button;
    return typeof button === "string" ? JSON.parse(button) as string : undefined;
  }

  cleanup() {
    const now = Date.now();
    if (now - this.lastCleanup < day) return;
    this.lastCleanup = now;
    this.db.prepare("DELETE FROM send_ledger WHERE touched < ?").run(now - 14 * day);
    this.db.prepare(`DELETE FROM send_ledger WHERE rowid IN (
      SELECT rowid FROM send_ledger ORDER BY touched DESC LIMIT -1 OFFSET 10000
    ) AND touched < ?`).run(now - 7 * day);
    this.db.prepare("DELETE FROM message_groups WHERE touched < ?").run(now - 30 * day);
  }

  ledger(bot: string, conversation: string, key: string): LedgerPiece[] | undefined {
    const row = this.db.prepare("SELECT pieces FROM send_ledger WHERE bot = ? AND conversation = ? AND key = ?")
      .get(bot, conversation, key);
    return row ? JSON.parse(row.pieces as string) : undefined;
  }

  createLedger(bot: string, conversation: string, key: string, pieces: Piece[]) {
    this.transaction(() => {
      const existing = this.ledger(bot, conversation, key);
      const plan = pieces.map(piece => ({ piece, state: "pending" } satisfies LedgerPiece));
      if (!existing) {
        this.db.prepare(`INSERT INTO send_ledger (bot, conversation, key, pieces, touched)
          VALUES (?, ?, ?, ?, ?)`).run(bot, conversation, key, JSON.stringify(plan), Date.now());
      } else if (existing.every(slot => slot.state === "pending")) {
        this.saveLedger(bot, conversation, key, plan);
      }
    });
  }

  claim(bot: string, conversation: string, key: string, index: number): Piece | undefined {
    return this.transaction(() => {
      const plan = this.ledger(bot, conversation, key) ?? invariantFailure("Expected this.ledger");
      if (plan.some(slot => slot.state === "unknown" || slot.state === "in-flight")
        || plan[index]?.state !== "pending") return;
      plan[index].state = "in-flight";
      this.saveLedger(bot, conversation, key, plan);
      return plan[index].piece;
    });
  }

  finish(
    bot: string, conversation: string, key: string, index: number,
    outcome: SentMessage | Piece[] | "pending" | "unknown",
  ) {
    this.transaction(() => {
      const plan = this.ledger(bot, conversation, key) ?? invariantFailure("Expected this.ledger");
      if (Array.isArray(outcome)) {
        plan.splice(index, 1, ...outcome.map(piece => ({ piece, state: "pending" } satisfies LedgerPiece)));
      } else if (typeof outcome === "string") {
        plan[index].state = outcome;
      } else {
        plan[index] = { ...plan[index], state: "sent", sent: outcome };
        const root = (plan[0].sent ?? invariantFailure("Expected plan")).id;
        const group = this.group(bot, conversation, root) ?? [];
        group.push(outcome);
        this.saveGroup(bot, conversation, group);
      }
      this.saveLedger(bot, conversation, key, plan);
    });
  }

  private saveLedger(bot: string, conversation: string, key: string, pieces: LedgerPiece[]) {
    this.db.prepare("UPDATE send_ledger SET pieces = ?, touched = ? WHERE bot = ? AND conversation = ? AND key = ?")
      .run(JSON.stringify(pieces), Date.now(), bot, conversation, key);
  }

  group(bot: string, conversation: string, root: string): SentMessage[] | undefined {
    const row = this.db.prepare("SELECT messages FROM message_groups WHERE bot = ? AND conversation = ? AND root = ?")
      .get(bot, conversation, root);
    return row ? JSON.parse(row.messages as string) : undefined;
  }

  saveGroup(bot: string, conversation: string, group: SentMessage[]) {
    this.db.prepare(`INSERT INTO message_groups (bot, conversation, root, messages, touched) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (bot, conversation, root) DO UPDATE SET messages = excluded.messages, touched = excluded.touched`)
      .run(bot, conversation, group[0].id, JSON.stringify(group), Date.now());
  }

  private transaction<T>(execute: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = execute();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

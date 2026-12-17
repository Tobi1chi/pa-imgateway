import { fail as invariantFailure } from "node:assert/strict";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { AttachmentChoice, AttachmentDelivery } from "./attachment-delivery.ts";
import type { ApprovalOutcome, Binding, ChannelStatus, InboundAction, InboundMessage, OutboundMessage, PairResult, PendingPair, UserDelivery } from "./types.ts";

export interface Route { channel: string; account: string; conversation: string }
export interface Destination extends Route { replyTo?: string; isGroup?: boolean }
export interface Job extends UserDelivery {
  attachmentDelivery?: AttachmentDelivery;
  destination?: Destination;
  direct?: boolean;
  resultOf?: string;
  bypassWindow?: boolean;
  presentation?: OutboundMessage["presentation"];
  approval?: string;
  approvalTimeoutMs?: number;
  pairCode?: string;
  retryFirst?: boolean;
  afterKey?: string;
  receiptKey?: string;
  edit?: { messageId: string; fallback?: boolean; notice?: string; timeoutMs?: number; suffix?: string };
}
export interface OutboxRow {
  seq: number; orderSeq: number | null; partRoute: string | null; waitRoute: string | null;
  retrySince: number | null; key: string; payload: string; state: "queued" | "sending" | "sent" | "uncertain" | "cancelled" | "failed";
  due: number; attempts: number; channel: string | null; route: string | null;
  sendChoice: string | null; unsupportedAttempts: number; failureDetail: string | null;
  pinned: string | null; idempotent: number; explicit: number; ambiguous: string; chosen: string | null;
}
export interface Receipt extends Route {
  key: string; messageId: string; topic: string | null; outbound: string; token: string | null;
}
export interface PairRow extends PendingPair { lastReply: number | null; messageId: string; created: number }
export interface ApprovalRow {
  id: string; key: string; deadline: number; state: "pending" | "done";
  outcome: ApprovalOutcome | null; resolved: number | null; note: string | null;
  actor: string | null; hinted: number;
}
export type StoredStatus = Omit<ChannelStatus, "bound" | "pending" | "uncertain" | "windowOpen" | "failed" | "lastFailure">;
export const HEARTBEAT_MS = 1000;
export const STALE_MS = 4 * HEARTBEAT_MS;
export const NEVER = Number.MAX_SAFE_INTEGER;

export function parse<T>(json: string): T { return JSON.parse(json) as T; }

import {channel as diagnostic} from "node:diagnostics_channel";
export function enqueue(store: Store, job: Job, now: number, part?: { seq: number; route: Route }): boolean {
  const channel = job.destination?.channel ?? job.preferChannel ?? store.get<{ channel: string }>(
    "SELECT s.channel FROM seen s JOIN binding b USING(channel, account, senderId) ORDER BY s.inboundSeq DESC LIMIT 1",
  )?.channel ?? null;
  const inserted=!!store.run(
    "INSERT OR IGNORE INTO outbox (key, payload, urgent, due, channel, orderSeq, partRoute) VALUES (?, ?, ?, ?, ?, ?, ?)",
    job.key, JSON.stringify(job), Number(job.urgent), now, channel, part?.seq ?? null, part ? JSON.stringify(routeOf(part.route)) : null,
  ).changes;
  diagnostic("pa.trace").publish({action:"gateway.queue",deliveryId:job.key,status:inserted?"queued":"duplicate"});
  return inserted;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    chmodSync(dataDir, 0o700);
    this.db = new DatabaseSync(join(dataDir, "gateway.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS inbox (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL, kind TEXT NOT NULL,
        channel TEXT NOT NULL, account TEXT NOT NULL, conversation TEXT NOT NULL,
        state TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, dispatch TEXT, handedAt INTEGER, relayTurn TEXT, finishedAt INTEGER, purged INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS inbox_queue ON inbox(state, due, seq);
      CREATE INDEX IF NOT EXISTS inbox_order ON inbox(channel, account, conversation, state, seq);
      CREATE TABLE IF NOT EXISTS binding (
        channel TEXT NOT NULL, account TEXT NOT NULL, senderId TEXT NOT NULL, name TEXT,
        PRIMARY KEY (channel, account, senderId)
      );
      CREATE TABLE IF NOT EXISTS seen (
        channel TEXT NOT NULL, account TEXT NOT NULL, conversation TEXT NOT NULL, senderId TEXT NOT NULL,
        isGroup INTEGER NOT NULL, at INTEGER NOT NULL, inboundSeq INTEGER NOT NULL,
        PRIMARY KEY (channel, account, conversation, senderId)
      );
      CREATE TABLE IF NOT EXISTS pair (
        code TEXT PRIMARY KEY, channel TEXT NOT NULL, account TEXT NOT NULL, senderId TEXT NOT NULL,
        name TEXT, conversation TEXT NOT NULL, expiresAt INTEGER NOT NULL, created INTEGER NOT NULL,
        lastReply INTEGER, messageId TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS pair_sender ON pair(channel, account, senderId, expiresAt);
      CREATE TABLE IF NOT EXISTS outbox (
        seq INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, payload TEXT NOT NULL, urgent INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued', due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        channel TEXT, route TEXT, pinned TEXT, idempotent INTEGER NOT NULL DEFAULT 0,
        explicit INTEGER NOT NULL DEFAULT 0, ambiguous TEXT NOT NULL DEFAULT '[]', chosen TEXT, finishedAt INTEGER,
        sendChoice TEXT, unsupportedAttempts INTEGER NOT NULL DEFAULT 0, failureDetail TEXT,
        retrySince INTEGER, waitRoute TEXT, orderSeq INTEGER, partRoute TEXT
      );
      CREATE INDEX IF NOT EXISTS outbox_queue ON outbox(state, urgent DESC, seq);
      CREATE TABLE IF NOT EXISTS token (
        token TEXT PRIMARY KEY, key TEXT NOT NULL REFERENCES outbox(key),
        channel TEXT NOT NULL, account TEXT NOT NULL, conversation TEXT NOT NULL, outbound TEXT NOT NULL,
        UNIQUE(key, channel, account, conversation)
      );
      CREATE TABLE IF NOT EXISTS receipt (
        key TEXT NOT NULL REFERENCES outbox(key), channel TEXT NOT NULL, account TEXT NOT NULL,
        conversation TEXT NOT NULL, messageId TEXT NOT NULL, topic TEXT, outbound TEXT NOT NULL, token TEXT,
        PRIMARY KEY (channel, account, conversation, messageId)
      );
      CREATE INDEX IF NOT EXISTS receipt_key ON receipt(key);
      CREATE TABLE IF NOT EXISTS topic (
        channel TEXT NOT NULL, account TEXT NOT NULL, conversation TEXT NOT NULL, topic TEXT NOT NULL,
        messageId TEXT NOT NULL, PRIMARY KEY(channel, account, conversation, topic)
      );
      CREATE TABLE IF NOT EXISTS approval (
        id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL REFERENCES outbox(key), deadline INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', outcome TEXT, resolved INTEGER, note TEXT, actor TEXT,
        hinted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS attachment_gc (path TEXT PRIMARY KEY, readyAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_status (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, detail TEXT, since INTEGER NOT NULL,
        lastInboundAt INTEGER, lastOutboundAt INTEGER, windowOpen INTEGER
      );
      CREATE TABLE IF NOT EXISTS heartbeat (singleton INTEGER PRIMARY KEY CHECK(singleton=1), at INTEGER NOT NULL);
    `);
    // Older hosts created these tables before retaining terminal timestamps.
    this.addColumn("inbox", "finishedAt", "INTEGER", () => {
      // Old hosts marked attempted messages but not actions. Keep uncertain action handoffs pinned.
      this.run("UPDATE inbox SET handedAt=due WHERE kind='action' AND state='pending' AND dispatch='agentmsg' AND handedAt IS NULL");
    });
    this.addColumn("inbox", "purged", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("outbox", "finishedAt", "INTEGER");
    this.addColumn("outbox", "sendChoice", "TEXT");
    this.addColumn("outbox", "unsupportedAttempts", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("outbox", "failureDetail", "TEXT");
    this.addColumn("outbox", "retrySince", "INTEGER");
    this.addColumn("outbox", "waitRoute", "TEXT");
    this.addColumn("outbox", "orderSeq", "INTEGER");
    this.addColumn("outbox", "partRoute", "TEXT", () => {
      this.run(`UPDATE outbox AS part SET
        orderSeq=(SELECT root.seq FROM outbox root WHERE root.key=json_extract(part.payload,'$.receiptKey')),
        partRoute=json_object('channel',json_extract(payload,'$.destination.channel'),
          'account',json_extract(payload,'$.destination.account'),'conversation',json_extract(payload,'$.destination.conversation'))
        WHERE part.state IN ('queued','sending') AND json_type(part.payload,'$.afterKey')='text'
          AND json_type(part.payload,'$.destination.channel')='text'`);
    });
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS inbox_retention ON inbox(state, purged, finishedAt, due);
      CREATE INDEX IF NOT EXISTS outbox_retention ON outbox(state, finishedAt, due);
      CREATE INDEX IF NOT EXISTS outbox_pinned ON outbox(pinned) WHERE state IN ('queued','sending') AND pinned IS NOT NULL;
      CREATE INDEX IF NOT EXISTS outbox_part_route ON outbox(partRoute) WHERE state IN ('queued','sending') AND partRoute IS NOT NULL;
    `);
  }

  private addColumn(table: "inbox" | "outbox", column: string, declaration: string, migrate?: () => void) {
    if (this.all<{ name: string }>(`PRAGMA table_info(${table})`).some(info => info.name === column)) return;
    this.transaction(() => {
      if (!this.all<{ name: string }>(`PRAGMA table_info(${table})`).some(info => info.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
        migrate?.();
      }
    });
  }

  finishOutbox(key: string, state: "sent" | "cancelled", now: number, channel?: string) {
    this.run("UPDATE outbox SET state=?,finishedAt=?,channel=COALESCE(?,channel),pinned=NULL WHERE key=?",
      state, now, channel ?? null, key);
  }

  setSending(key: string, route: Route, idempotent: boolean, choice: AttachmentChoice | undefined) {
    const canonical = JSON.stringify(routeOf(route));
    this.run(`UPDATE outbox SET state='sending',channel=?,route=?,pinned=CASE WHEN pinned=? THEN pinned END,
      waitRoute=NULL,idempotent=?,explicit=0,sendChoice=? WHERE key=?`,
      route.channel, canonical, canonical, Number(idempotent), choice ? JSON.stringify(choice) : null, key);
  }

  nextInboundSeq(): number {
    return (this.get<{ seq: number }>(`SELECT MAX(
      COALESCE((SELECT MAX(seq) FROM inbox),0), COALESCE((SELECT MAX(inboundSeq) FROM seen),0)) + 1 AS seq`) ?? invariantFailure("Expected this.get")).seq;
  }

  inboundSource(id: string): { dispatch: string | null; destination?: Destination } | undefined {
    const row = this.get<{ payload: string; kind: string; state: string; dispatch: string | null }>(
      "SELECT payload,kind,state,dispatch FROM inbox WHERE id=?", id);
    if (!row) return;
    const source = { dispatch: row.dispatch };
    if (row.state !== "pending" && row.state !== "done") return source;
    if (row.kind === "action") {
      const action = parse<InboundAction>(row.payload);
      if (!this.isBound(action, action.senderId)) return source;
      const group = this.get<{ isGroup: number }>(
        "SELECT isGroup FROM seen WHERE channel=? AND account=? AND conversation=? AND senderId=?",
        action.channel, action.account, action.conversation, action.senderId)?.isGroup;
      return { ...source, destination: { ...routeOf(action), ...(group ? { isGroup: true, replyTo: action.messageId } : {}) } };
    }
    const message = parse<InboundMessage>(row.payload);
    if (!this.isBound(message, message.sender.id)) return source;
    const prefix = `${message.channel}:${message.account}:`;
    const replyTo = message.id.startsWith(prefix) ? message.id.slice(prefix.length) : message.id;
    return { ...source, destination: { ...routeOf(message), ...(message.isGroup ? { isGroup: true, replyTo } : {}) } };
  }

  run(sql: string, ...params: SQLInputValue[]) { return this.db.prepare(sql).run(...params); }
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  isBound(route: Route, senderId: string): boolean {
    return !!this.get("SELECT 1 FROM binding WHERE channel=? AND account=? AND senderId=?", route.channel, route.account, senderId);
  }
  bindings(): Binding[] {
    return this.all<Binding>("SELECT channel,account,senderId,name FROM binding ORDER BY rowid").map(cleanBinding);
  }

  seenTargets() {
    return this.all<Destination & { at: number; inboundSeq: number }>(`SELECT s.channel,s.account,s.conversation,s.at,s.inboundSeq,s.isGroup
      FROM seen s JOIN binding b USING(channel,account,senderId) ORDER BY s.inboundSeq DESC`);
  }
  pairs(now: number): PendingPair[] {
    return this.all<PendingPair>(
      "SELECT channel,account,senderId,name,code,expiresAt,conversation FROM pair WHERE consumed=0 AND expiresAt>? ORDER BY created", now,
    ).map(pair => ({ code: pair.code, expiresAt: pair.expiresAt, conversation: pair.conversation, ...cleanBinding(pair) }));
  }
  confirm(code: string, now: number): PairResult {
    return this.transaction(() => {
      const pair = this.get<PairRow>("SELECT * FROM pair WHERE code=? AND consumed=0", code.trim().toUpperCase());
      if (!pair) return { ok: false, reason: "not-found" };
      if (pair.expiresAt <= now) return { ok: false, reason: "expired" };
      this.run("UPDATE pair SET consumed=1 WHERE code=?", pair.code);
      this.run("INSERT OR IGNORE INTO binding VALUES (?, ?, ?, ?)", pair.channel, pair.account, pair.senderId, pair.name ?? null);
      const inbox = this.get<{ seq: number; payload: string }>("SELECT seq,payload FROM inbox WHERE id=?", pair.messageId);
      if (inbox) {
        this.see(parse<InboundMessage>(inbox.payload), now, inbox.seq);
        this.run("UPDATE inbox SET state='pending', due=? WHERE seq=? AND state='pair'", now, inbox.seq);
      }
      // The binding, greeting and parked message become visible to the host together.
      enqueue(this, {
        key: `pair:confirmed:${pair.code}`, text: "绑好了。以后在这儿跟我说就行。",
        urgent: true, destination: routeOf(pair), direct: true,
      }, now);
      this.reopen(now);
      return { ok: true, ...cleanBinding(pair) };
    });
  }
  unbind(channel: string, account: string, senderId: string): boolean {
    return !!this.run("DELETE FROM binding WHERE channel=? AND account=? AND senderId=?", channel, account, senderId).changes;
  }
  see(message: InboundMessage, now: number, seq: number) {
    this.run(`INSERT INTO seen VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel,account,conversation,senderId) DO UPDATE SET
      isGroup=excluded.isGroup, at=excluded.at, inboundSeq=excluded.inboundSeq
      WHERE excluded.inboundSeq>=seen.inboundSeq`,
    message.channel, message.account, message.conversation, message.sender.id, Number(message.isGroup), now, seq);
    this.run("UPDATE channel_status SET lastInboundAt=MAX(COALESCE(lastInboundAt,?),?) WHERE id=?", now, now, message.channel);
    this.reopen(now, message.channel);
  }
  reopen(now: number, channel?: string) {
    this.run(`UPDATE outbox SET due=? WHERE state='queued' AND (pinned IS NULL OR idempotent=1) AND due>? AND due<?
      AND (? IS NULL OR channel IS NULL OR channel=? OR json_extract(payload,'$.direct') IS NOT 1)`,
    now, now, NEVER, channel ?? null, channel ?? null);
  }
  status(state: StoredStatus) {
    this.run(`INSERT INTO channel_status (id,state,detail,since) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state,detail=excluded.detail,
      since=CASE WHEN channel_status.state=excluded.state AND channel_status.detail IS excluded.detail
        THEN channel_status.since ELSE excluded.since END, windowOpen=NULL`,
    state.id, state.state, state.detail ?? null, state.since);
  }
  statuses(): ChannelStatus[] {
    return this.all<ChannelStatus>(`SELECT id,state,detail,since,lastInboundAt,lastOutboundAt,windowOpen,
      EXISTS(SELECT 1 FROM binding WHERE channel=id) AS bound,
      (SELECT COUNT(*) FROM outbox WHERE state IN ('queued','sending') AND channel=id) AS pending,
      (SELECT COUNT(*) FROM outbox WHERE state='uncertain' AND channel=id) AS uncertain,
      (SELECT COUNT(*) FROM outbox WHERE state='failed' AND channel=id) AS failed,
      (SELECT failureDetail FROM outbox WHERE state='failed' AND channel=id ORDER BY finishedAt DESC,seq DESC LIMIT 1) AS lastFailure
      FROM channel_status ORDER BY id`).map(row => ({
      id: row.id, state: row.state, since: row.since, bound: !!row.bound, pending: row.pending, uncertain: row.uncertain,
      ...(row.failed ? { failed: row.failed, lastFailure: row.lastFailure } : {}),
      ...(row.detail == null ? {} : { detail: row.detail }),
      ...(row.lastInboundAt == null ? {} : { lastInboundAt: row.lastInboundAt }),
      ...(row.lastOutboundAt == null ? {} : { lastOutboundAt: row.lastOutboundAt }),
      ...(row.windowOpen == null ? {} : { windowOpen: !!row.windowOpen }),
    }));
  }
  queue() {
    return this.all<{ key: string; state: string; channel: string | null; due: number; attempts: number; detail: string | null }>(
      "SELECT key,state,channel,due,attempts,failureDetail AS detail FROM outbox WHERE state IN ('queued','sending','uncertain','failed') ORDER BY urgent DESC,seq",
    );
  }
  retry(key: string, now: number): boolean {
    return !!this.run(`UPDATE outbox SET state='queued',due=?,attempts=0,pinned=NULL,explicit=1,ambiguous='[]',
      unsupportedAttempts=0,failureDetail=NULL,finishedAt=NULL,sendChoice=NULL,waitRoute=NULL,payload=json_remove(payload,'$.attachmentDelivery')
      WHERE key=? AND state IN ('queued','uncertain','failed')`, now, key).changes;
  }
  close() { this.db.close(); }
}

function cleanBinding(row: Binding): Binding {
  const { channel, account, senderId, name } = row;
  return { channel, account, senderId, ...(name == null ? {} : { name }) };
}

export function routeOf(row: Route): Route {
  return { channel: row.channel, account: row.account, conversation: row.conversation };
}

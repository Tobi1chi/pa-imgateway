import { fail as invariantFailure } from "node:assert/strict";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Device } from "./types.ts";

export interface FileRow {
  id: string;
  device: string;
  kind: "image" | "voice" | "file";
  mime: string;
  name: string | null;
  size: number;
  path: string;
  created: number;
}

export interface FrameRow { seq: number; key: string; payload: string }
export interface SendRow { device: string; key: string; state: "pending" | "acked" | "withdrawn"; lastSeq: number; messageIds: string; at: number }
export type RedeemResult = "ok" | "not-found" | "expired";

export class StateStoreError extends Error {
  constructor() { super("手机通道的状态库打不开，请检查状态目录权限。"); }
}

/** Durable state shared by the adapter and the `pa-app-pair` command (WAL, busy timeout). */
export class Store {
  readonly db: DatabaseSync;

  constructor(stateDir: string) {
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      chmodSync(stateDir, 0o700);
      this.db = new DatabaseSync(join(stateDir, "app.sqlite"));
      chmodSync(join(stateDir, "app.sqlite"), 0o600);
    } catch {
      throw new StateStoreError();
    }
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS device (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, tokenHash TEXT UNIQUE NOT NULL,
        created INTEGER NOT NULL, lastSeen INTEGER, seq INTEGER NOT NULL DEFAULT 0, acked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS frame (
        device TEXT NOT NULL, seq INTEGER NOT NULL, key TEXT NOT NULL, send TEXT, payload TEXT NOT NULL, PRIMARY KEY (device, seq)
      );
      CREATE TABLE IF NOT EXISTS send (
        device TEXT NOT NULL, key TEXT NOT NULL, state TEXT NOT NULL, lastSeq INTEGER NOT NULL,
        messageIds TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (device, key)
      );
      CREATE TABLE IF NOT EXISTS inbound (device TEXT NOT NULL, clientId TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (device, clientId));
      CREATE TABLE IF NOT EXISTS topic (device TEXT NOT NULL, topic TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (device, topic));
      CREATE TABLE IF NOT EXISTS approval (device TEXT NOT NULL, key TEXT NOT NULL, open INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (device, key));
      CREATE TABLE IF NOT EXISTS pair (code TEXT PRIMARY KEY, created INTEGER NOT NULL, expiresAt INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS file (
        id TEXT PRIMARY KEY, device TEXT NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL, name TEXT,
        size INTEGER NOT NULL, path TEXT NOT NULL, created INTEGER NOT NULL
      );
    `);
  }

  close() { if (this.db.isOpen) this.db.close(); }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
  run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }
  transaction<T>(work: () => T): T {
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

  // Devices

  devices(): Device[] {
    return this.all<Device>("SELECT id,name,platform,created,lastSeen,seq,acked FROM device ORDER BY created");
  }
  device(id: string): Device | undefined {
    return this.get<Device>("SELECT id,name,platform,created,lastSeen,seq,acked FROM device WHERE id=?", id);
  }
  deviceByToken(tokenHash: string): Device | undefined {
    return this.get<Device>("SELECT id,name,platform,created,lastSeen,seq,acked FROM device WHERE tokenHash=?", tokenHash);
  }
  tokenMatches(id: string, tokenHash: string): boolean {
    return !!this.get("SELECT 1 FROM device WHERE id=? AND tokenHash=?", id, tokenHash);
  }
  /** Pairing the same device again replaces its token but keeps its sequence. */
  saveDevice(device: Pick<Device, "id" | "name" | "platform">, tokenHash: string, now: number) {
    this.run(`INSERT INTO device (id,name,platform,tokenHash,created) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,platform=excluded.platform,tokenHash=excluded.tokenHash`,
    device.id, device.name, device.platform, tokenHash, now);
  }
  touch(id: string, name: string, platform: string, now: number) {
    this.run("UPDATE device SET name=?,platform=?,lastSeen=? WHERE id=?", name, platform, now, id);
  }
  /** Returns stored file paths so the caller can delete them. */
  removeDevice(id: string): { removed: boolean; files: string[] } {
    return this.transaction(() => {
      const files = this.all<{ path: string }>("SELECT path FROM file WHERE device=?", id).map(row => row.path);
      const removed = this.run("DELETE FROM device WHERE id=?", id).changes > 0;
      for (const table of ["frame", "send", "inbound", "topic", "approval", "file"]) this.run(`DELETE FROM ${table} WHERE device=?`, id);
      return { removed, files };
    });
  }

  // Sequence log

  /** Reserve `count` consecutive sequence numbers and return the first. */
  reserve(device: string, count: number): number {
    const row = this.get<{ seq: number }>("UPDATE device SET seq=seq+? WHERE id=? RETURNING seq", count, device);
    if (!row) throw new Error("设备不存在");
    return row.seq - count + 1;
  }
  /** Keep host sequence numbers above whatever the phone has already stored (e.g. after a state reset). */
  raiseSeq(device: string, atLeast: number) {
    this.run("UPDATE device SET seq=? WHERE id=? AND seq<?", atLeast, device, atLeast);
  }
  /** `send` names the adapter.send() key a frame belongs to, so a timed-out send can be withdrawn. */
  addFrame(device: string, seq: number, key: string, payload: string, send: string | null = null) {
    this.run("INSERT INTO frame (device,seq,key,send,payload) VALUES (?,?,?,?,?)", device, seq, key, send, payload);
  }
  frames(device: string, after: number): FrameRow[] {
    return this.all<FrameRow>("SELECT seq,key,payload FROM frame WHERE device=? AND seq>? ORDER BY seq", device, after);
  }
  /** Cumulative acknowledgement. Returns the device's acknowledged sequence afterwards. */
  ack(device: string, seq: number): number {
    return this.transaction(() => {
      const row = this.get<{ acked: number }>(
        "UPDATE device SET acked=MAX(acked,MIN(?,seq)) WHERE id=? RETURNING acked", seq, device);
      if (!row) return 0;
      this.run("DELETE FROM frame WHERE device=? AND seq<=?", device, row.acked);
      this.run("UPDATE send SET state='acked' WHERE device=? AND state='pending' AND lastSeq<=?", device, row.acked);
      return row.acked;
    });
  }
  /** Withdrawn frames are never replayed. Returns false if an ack already covered the send. */
  withdraw(device: string, key: string): boolean {
    return this.transaction(() => {
      if (!this.get("SELECT 1 FROM send WHERE device=? AND key=? AND state='pending'", device, key)) return false;
      this.run("DELETE FROM frame WHERE device=? AND send=?", device, key);
      this.run("DELETE FROM approval WHERE device=? AND key=? AND open=1", device, key);
      this.run("UPDATE send SET state='withdrawn' WHERE device=? AND key=?", device, key);
      return true;
    });
  }
  /** Sends left pending by an earlier process have outlived their ack window. */
  withdrawStale(): number {
    return this.transaction(() => {
      const rows = this.all<{ device: string; key: string }>("SELECT device,key FROM send WHERE state='pending'");
      for (const row of rows) {
        this.run("DELETE FROM frame WHERE device=? AND send=?", row.device, row.key);
        this.run("DELETE FROM approval WHERE device=? AND key=? AND open=1", row.device, row.key);
      }
      this.run("UPDATE send SET state='withdrawn' WHERE state='pending'");
      return rows.length;
    });
  }

  sendRecord(device: string, key: string): SendRow | undefined {
    return this.get<SendRow>("SELECT * FROM send WHERE device=? AND key=?", device, key);
  }
  saveSend(device: string, key: string, lastSeq: number, messageIds: string[], now: number) {
    this.run(`INSERT INTO send (device,key,state,lastSeq,messageIds,at) VALUES (?,?,'pending',?,?,?)
      ON CONFLICT(device,key) DO UPDATE SET state='pending',lastSeq=excluded.lastSeq,messageIds=excluded.messageIds,at=excluded.at`,
    device, key, lastSeq, JSON.stringify(messageIds), now);
  }

  // Inbound de-duplication

  accepted(device: string, clientId: string): boolean {
    return !!this.get("SELECT 1 FROM inbound WHERE device=? AND clientId=?", device, clientId);
  }
  accept(device: string, clientId: string, now: number) {
    this.run("INSERT OR IGNORE INTO inbound VALUES (?,?,?)", device, clientId, now);
  }

  // Topics and approvals

  topicAnchor(device: string, topic: string): string | undefined {
    return this.get<{ key: string }>("SELECT key FROM topic WHERE device=? AND topic=?", device, topic)?.key;
  }
  rememberTopic(device: string, topic: string, key: string) {
    this.run("INSERT OR IGNORE INTO topic VALUES (?,?,?)", device, topic, key);
  }
  openApproval(device: string, key: string, now: number) {
    this.run("INSERT INTO approval VALUES (?,?,1,?) ON CONFLICT(device,key) DO UPDATE SET open=1,at=excluded.at", device, key, now);
  }
  isApproval(device: string, key: string): boolean {
    return !!this.get("SELECT 1 FROM approval WHERE device=? AND key=?", device, key);
  }
  closeApproval(device: string, key: string): boolean {
    return this.run("UPDATE approval SET open=0 WHERE device=? AND key=? AND open=1", device, key).changes > 0;
  }
  waiting(device: string): number {
    return (this.get<{ n: number }>("SELECT COUNT(*) AS n FROM approval WHERE device=? AND open=1", device) ?? invariantFailure("Expected this.get")).n;
  }

  // Pairing codes

  addPair(code: string, now: number, ttlMs: number) {
    this.run("INSERT INTO pair (code,created,expiresAt) VALUES (?,?,?)", code, now, now + ttlMs);
  }
  hasPair(code: string): boolean {
    return !!this.get("SELECT 1 FROM pair WHERE code=?", code);
  }
  /** Consumes the code atomically: a second redemption finds nothing. */
  redeem(code: string, now: number): RedeemResult {
    return this.transaction(() => {
      const row = this.get<{ expiresAt: number }>("SELECT expiresAt FROM pair WHERE code=? AND consumed=0", code);
      if (!row) return "not-found";
      if (row.expiresAt <= now) return "expired";
      this.run("UPDATE pair SET consumed=1 WHERE code=?", code);
      return "ok";
    });
  }
  pendingPairs(now: number): Array<{ code: string; expiresAt: number }> {
    return this.all("SELECT code,expiresAt FROM pair WHERE consumed=0 AND expiresAt>? ORDER BY created", now);
  }

  // Files

  addFile(row: FileRow) {
    this.run("INSERT INTO file VALUES (?,?,?,?,?,?,?,?)", row.id, row.device, row.kind, row.mime, row.name, row.size, row.path, row.created);
  }
  file(device: string, id: string): FileRow | undefined {
    return this.get<FileRow>("SELECT * FROM file WHERE id=? AND device=?", id, device);
  }

  /** Drops bookkeeping the protocol no longer needs; returns expired file paths to delete. */
  prune(now: number, fileRetentionMs: number): string[] {
    return this.transaction(() => {
      const month = now - 30 * 86_400_000;
      this.run("DELETE FROM send WHERE at<? AND state<>'pending'", month);
      this.run("DELETE FROM inbound WHERE at<?", month);
      this.run("DELETE FROM approval WHERE at<?", month);
      this.run("DELETE FROM pair WHERE expiresAt<?", now - 86_400_000);
      const files = this.all<{ path: string }>("SELECT path FROM file WHERE created<?", now - fileRetentionMs).map(row => row.path);
      this.run("DELETE FROM file WHERE created<?", now - fileRetentionMs);
      return files;
    });
  }
}

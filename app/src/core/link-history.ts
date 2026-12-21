import type { Store } from "./store.ts";

// These are phone-reported diagnostics, never an authority for routing or permissions.
// Store no exception text, URLs, message bodies, device names or tokens.
const kinds = new Set([
  "process_exit", "boot", "upgrade", "bound", "worker_start", "worker_done", "worker_retry", "service_start", "service_stop",
  "service_denied", "recover_error", "network_back", "dial", "retry", "online", "offline", "probe", "timeout",
  "connect", "send", "closed", "ws_close", "socket_close", "dns_error", "tls_error", "socket_error",
  "socket_timeout", "frame_error", "handshake_error", "dial_timeout", "dial_error", "replaced", "version",
  "unauthorized", "edge_timeout", "edge_error",
]);
const route = (x: unknown) => x === "lan" || x === "relay" ? x : null;
const number = (x: unknown) => Number.isSafeInteger(x) && Number(x) >= 0 ? Number(x) : null;
const retention = 14 * 86_400_000;

export class LinkHistory {
  private readonly store: Store;
  private readonly warn: () => void;

  constructor(store: Store, now: number, warn: () => void = () => {}) {
    this.store = store;
    this.warn = warn;
    const forget = `
      DELETE FROM app_connection WHERE device=OLD.id;
      DELETE FROM app_link_event WHERE device=OLD.id;`;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS app_connection (
        id INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT NOT NULL, runtime TEXT, version TEXT, build INTEGER,
        path TEXT, openedAt INTEGER NOT NULL, lastIn INTEGER, endedAt INTEGER, reason TEXT, code INTEGER
      );
      CREATE TABLE IF NOT EXISTS app_link_event (
        device TEXT, id TEXT, at INTEGER NOT NULL, receivedAt INTEGER NOT NULL, kind TEXT NOT NULL,
        path TEXT, attempt INTEGER, delayMs INTEGER, code INTEGER, elapsed INTEGER, PRIMARY KEY(device,id)
      );
      CREATE TRIGGER IF NOT EXISTS app_links_forget AFTER DELETE ON device BEGIN ${forget} END;
      CREATE TRIGGER IF NOT EXISTS app_links_rotate AFTER UPDATE OF tokenHash ON device
        WHEN OLD.tokenHash <> NEW.tokenHash BEGIN ${forget} END;
    `);
    // A crash has no confirmed disconnect timestamp. Mark when that was detected.
    store.run("UPDATE app_connection SET reason='host_restart',endedAt=? WHERE endedAt IS NULL", now);
  }

  // Diagnostic writes must not tear down a working socket or crash a close callback.
  private record<T>(write: () => T, fallback: T): T {
    try { return write(); } catch {
      this.warn();
      return fallback;
    }
  }

  open(device: string, now: number, client?: Record<string, unknown>) {
    const c = client ?? {};
    const runtime = ["dart", "kotlin", "swift"].find(x => x === c.runtime) ?? null;
    const version = typeof c.version === "string" && /^[0-9][.0-9A-Za-z+-]{0,39}$/.test(c.version) ? c.version : null;
    return this.record(() => this.store.transaction(() => {
      this.store.run("DELETE FROM app_connection WHERE endedAt < ?", now - retention);
      this.store.run("DELETE FROM app_link_event WHERE receivedAt < ?", now - retention);
      if (Array.isArray(c.events)) {
        for (const e of c.events.slice(-64)) {
          if (!e || typeof e.id !== "string" || !/^[a-f0-9-]{36}$/.test(e.id) ||
              !kinds.has(e.kind) || number(e.at) === null || e.at < now - retention || e.at > now + 60000) continue;
          this.store.run(`INSERT OR IGNORE INTO app_link_event
            (device,id,at,receivedAt,kind,path,attempt,delayMs,code,elapsed) VALUES(?,?,?,?,?,?,?,?,?,?)`,
          device,e.id,e.at,now,e.kind,route(e.path),number(e.attempt),number(e.delayMs),number(e.code),number(e.elapsed));
        }
      }
      return Number(this.store.run(`INSERT INTO app_connection
        (device,runtime,version,build,path,openedAt) VALUES(?,?,?,?,?,?)`,
      device,runtime,version,number(c.build),route(c.path),now).lastInsertRowid);
    }), 0);
  }

  activity(id: number, lastIn: number) {
    if (id) this.record(() => this.store.run("UPDATE app_connection SET lastIn=? WHERE id=? AND endedAt IS NULL",lastIn,id), undefined);
  }

  end(id: number, lastIn: number, now: number, reason: string, code?: number) {
    if (id && this.store.db.isOpen) this.record(() => this.store.run(
      "UPDATE app_connection SET lastIn=?,endedAt=?,reason=?,code=? WHERE id=? AND endedAt IS NULL",
      lastIn,now,reason,code ?? null,id), undefined);
  }
}

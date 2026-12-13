import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ACCOUNT, CHANNEL } from "./config.ts";
import type { Binder, Logger } from "./types.ts";

/**
 * Binds a paired phone as the owner in the gateway database.
 *
 * The `paImGateway` service exposes no binding API to adapters; the gateway's own
 * `pa-imgateway pair <code>` command writes the same rows through its Store. Pairing
 * a phone already proves physical access to the host (the code is printed there), so
 * the adapter records the binding directly instead of asking for a second code. It also
 * marks the device as seen, the way the gateway's confirm step does, so proactive
 * messages can reach the phone before it has said anything.
 */
export function gatewayBinder(gatewayDir: string, logger?: Logger, now: () => number = Date.now): Binder {
  const path = join(gatewayDir, "gateway.sqlite");
  const withDb = <T>(work: (db: DatabaseSync) => T): T | undefined => {
    if (!existsSync(path)) {
      logger?.warn("还没有通道网关数据库，手机发第一句话时网关会给出配对码。");
      return;
    }
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      logger?.warn("没能写入通道网关的绑定表。");
      return;
    } finally {
      db.close();
    }
  };
  return {
    bind(device) {
      return withDb(db => {
        db.prepare(`INSERT INTO binding (channel,account,senderId,name) VALUES (?,?,?,?)
          ON CONFLICT(channel,account,senderId) DO UPDATE SET name=excluded.name`).run(CHANNEL, ACCOUNT, device.id, device.name);
        const { seq } = db.prepare(`SELECT MAX(COALESCE((SELECT MAX(seq) FROM inbox),0),
          COALESCE((SELECT MAX(inboundSeq) FROM seen),0)) + 1 AS seq`).get() as { seq: number };
        db.prepare(`INSERT INTO seen (channel,account,conversation,senderId,isGroup,at,inboundSeq) VALUES (?,?,?,?,0,?,?)
          ON CONFLICT(channel,account,conversation,senderId) DO UPDATE SET at=excluded.at,inboundSeq=excluded.inboundSeq`)
          .run(CHANNEL, ACCOUNT, device.id, device.id, now(), seq);
        return true;
      }) ?? false;
    },
    unbind(deviceId) {
      return withDb(db => {
        db.prepare("DELETE FROM seen WHERE channel=? AND account=? AND senderId=?").run(CHANNEL, ACCOUNT, deviceId);
        return db.prepare("DELETE FROM binding WHERE channel=? AND account=? AND senderId=?").run(CHANNEL, ACCOUNT, deviceId).changes > 0;
      }) ?? false;
    },
  };
}

import { unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { NEVER, parse, type Store } from "./store.ts";
import type { Attachment, HostConfig } from "./types.ts";

const DAY_MS = 86_400_000;
const BATCH = 32;

export async function removeAttachment(path: string) {
  try { await unlink(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export async function retain(store: Store, dataDir: string, config: HostConfig["retention"], now: number, signal: AbortSignal) {
  const attachmentDir = resolve(join(dataDir, "attachments"));
  store.transaction(() => {
    const bodies = store.all<{ seq: number; payload: string }>(`SELECT seq,payload FROM inbox AS i
      WHERE state IN ('done','ignored','pair') AND purged=0 AND COALESCE(finishedAt,due)<=?
      AND NOT EXISTS (SELECT 1 FROM pair p WHERE p.messageId=i.id AND p.consumed=0 AND p.expiresAt>?)
      ORDER BY COALESCE(finishedAt,due), seq LIMIT ?`, now - config.inboundBodyDays * DAY_MS, now, BATCH);
    for (const row of bodies) {
      const payload = parse<{ text?: string; attachments?: Attachment[] }>(row.payload);
      for (const a of payload.attachments ?? []) {
        if (dirname(resolve(a.path)) === attachmentDir) store.run("INSERT OR REPLACE INTO attachment_gc VALUES (?,?)", a.path, now);
      }
      if (payload.text !== undefined) payload.text = "";
      if (payload.attachments !== undefined) payload.attachments = [];
      store.run("UPDATE inbox SET payload=?,purged=1 WHERE seq=?", JSON.stringify(payload), row.seq);
    }
    const oldIds = now - config.inboundIdDays * DAY_MS;
    store.run(`DELETE FROM inbox WHERE seq IN (SELECT seq FROM inbox WHERE state IN ('done','ignored','pair') AND purged=1 AND COALESCE(finishedAt,due)<=?
      ORDER BY COALESCE(finishedAt,due), seq LIMIT ?)`, oldIds, BATCH);
    store.run("DELETE FROM pair WHERE code IN (SELECT code FROM pair WHERE expiresAt<=? AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.state IN ('queued','sending','uncertain') AND json_extract(o.payload,'$.pairCode')=pair.code) LIMIT ?)", oldIds, BATCH);

    const oldSends = now - config.outboundDays * DAY_MS;
    const jobs = store.all<{ key: string }>(`SELECT o.key FROM outbox o
      WHERE o.state IN ('sent','cancelled') AND COALESCE(o.finishedAt,o.due)<=?
        AND NOT EXISTS (SELECT 1 FROM approval a WHERE a.key=o.key AND a.state='pending')
        AND NOT EXISTS (SELECT 1 FROM outbox child WHERE child.state IN ('queued','sending','uncertain','failed') AND (
          json_extract(child.payload,'$.afterKey')=o.key OR json_extract(child.payload,'$.receiptKey')=o.key OR
          json_extract(child.payload,'$.finalizes')=o.key OR json_extract(child.payload,'$.resultOf')=o.key))
      ORDER BY COALESCE(o.finishedAt,o.due),o.seq LIMIT ?`, oldSends, BATCH);
    for (const { key } of jobs) {
      store.run(`DELETE FROM topic WHERE EXISTS (SELECT 1 FROM receipt r WHERE r.key=?
        AND (r.channel,r.account,r.conversation,r.messageId)=(topic.channel,topic.account,topic.conversation,topic.messageId))`, key);
      store.run("DELETE FROM token WHERE key=?", key);
      store.run("DELETE FROM receipt WHERE key=?", key);
      store.run("DELETE FROM approval WHERE key=?", key);
      store.run("DELETE FROM outbox WHERE key=?", key);
    }
  });
  const files = store.all<{ path: string }>("SELECT path FROM attachment_gc WHERE readyAt<=? AND readyAt<>? ORDER BY readyAt LIMIT ?", now, NEVER, BATCH);
  for (const { path } of files) {
    if (signal.aborted) return;
    try {
      if (dirname(resolve(path)) === attachmentDir) await removeAttachment(path);
      if (!signal.aborted) store.run("DELETE FROM attachment_gc WHERE path=?", path);
    } catch {
      if (!signal.aborted) store.run("UPDATE attachment_gc SET readyAt=? WHERE path=?", now + DAY_MS, path);
    }
  }
}

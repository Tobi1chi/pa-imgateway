import { existsSync, mkdirSync, renameSync, statSync, statfsSync } from "node:fs";
import { open } from "node:fs/promises";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { cleanMime, cleanName, kindOf, type FileStore } from "./files.ts";

type Transfer = {
  id: string;
  device: string;
  generation: string;
  request: string;
  dest: string;
  path: string;
  name: string;
  mime: string;
  size: number;
  offset: number;
  state: string;
};

const block = 256 * 1024;
const day = 86400000;
const reply = (status: number, error: string) => ({ status, body: { error } });

// A single outstanding block per transfer bounds RAM and lets interactive
// messages run between blocks. Only acknowledge the offset after fsync.
export class Transfers {
  private readonly files: FileStore;
  private busy = new Set<string>();
  constructor(files: FileStore) {
    this.files = files;
    files.store.db.exec(`
      CREATE TABLE IF NOT EXISTS hub_transfer(
        id TEXT PRIMARY KEY, device TEXT NOT NULL, generation TEXT NOT NULL,
        request TEXT NOT NULL, dest TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL,
        mime TEXT NOT NULL, size INTEGER NOT NULL, offset INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'open', touched INTEGER NOT NULL,
        UNIQUE(device,generation,request)
      );
      CREATE INDEX IF NOT EXISTS hub_transfer_age ON hub_transfer(state,touched);
    `);
  }

  prune() {
    const { store, now } = this.files;
    const partial = store.all<Transfer>(
      `SELECT * FROM hub_transfer WHERE state='open' AND
      (touched < ? OR NOT EXISTS(SELECT 1 FROM device WHERE id=hub_transfer.device AND tokenHash=generation))`,
      now() - day,
    );
    for (const row of partial) {
      if (this.busy.has(row.id)) continue;
      store.run("UPDATE hub_transfer SET state='expired',touched=? WHERE id=?", now(), row.id);
      void this.files.remove([`${row.path}.part`]);
    }
    store.run("DELETE FROM hub_transfer WHERE state!='open' AND touched<?", now() - 30 * day);
  }

  async handle(req: IncomingMessage, device: string, generation: string, request: string, max: number) {
    const { store, now } = this.files;
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(request)) return reply(400, "bad-id");
    const lookup = () =>
      store.get<Transfer>(
        "SELECT * FROM hub_transfer WHERE device=? AND generation=? AND request=?",
        device,
        generation,
        request,
      );
    let row = lookup();
    if (req.method === "POST") {
      const size = Number(req.headers["x-file-size"]);
      const dest = req.headers["x-file-destination"] ?? "pa.chat";
      const name = cleanName(req.headers["x-file-name"]) || "attachment";
      const mime = cleanMime(req.headers["content-type"]);
      if (
        typeof dest !== "string" ||
        !/^(device\.inbox|pa\.chat|extension\.[a-zA-Z0-9._-]{1,100})$/.test(dest)
      )
        return reply(400, "bad-destination");
      if (!Number.isSafeInteger(size) || size < 0 || size > (dest === "pa.chat" ? max : 1024 ** 3))
        return reply(413, "too-large");
      if (row && (row.size !== size || row.dest !== dest || row.mime !== mime || row.name !== name))
        return reply(409, "source-changed");
      if (!row) {
        const pending = store.get<{ n: number; bytes: number }>(
          "SELECT count(*) n,coalesce(sum(size-offset),0) bytes FROM hub_transfer WHERE device=? AND state='open'",
          device,
        );
        if (!pending) throw Error("Missing transfer totals");
        if (pending.n >= 32 || pending.bytes + size > 2 * 1024 ** 3) return reply(429, "quota");
        const id = randomUUID();
        const dir =
          dest === "pa.chat"
            ? this.files.dir
            : join(process.env.PA_HUB_INBOX || join(dirname(this.files.dir), "inbox"), dest);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const disk = statfsSync(dir);
        if (disk.bavail * disk.bsize < pending.bytes + size + 16 * 1024 ** 2) return reply(507, "no-space");
        const display = Array.from(name).slice(-50).join("");
        const file = join(dir, dest === "pa.chat" ? id : `${id}-${display}`);
        store.run(
          "INSERT INTO hub_transfer(id,device,generation,request,dest,path,name,mime,size,touched) VALUES(?,?,?,?,?,?,?,?,?,?)",
          id,
          device,
          generation,
          request,
          dest,
          file,
          name,
          mime,
          size,
          now(),
        );
        row = lookup();
      }
    }
    if (!row) return reply(404, "unknown-transfer");
    const { id, path, size, offset, mime, name, dest } = row;
    const status = (n: number, state: string) => ({
      status: 200,
      body: { id, offset: n, state, size, block },
    });
    if (row.state === "committed") return status(size, "committed");
    if (row.state !== "open") return reply(410, row.state);
    if (this.busy.has(id)) return reply(409, "busy");
    const part = `${path}.part`;
    if (req.method === "DELETE" && !existsSync(path)) {
      store.run("UPDATE hub_transfer SET state='cancelled',touched=? WHERE id=?", now(), id);
      await this.files.remove([part]);
      return status(offset, "cancelled");
    }
    this.busy.add(id);
    try {
      let end = offset;
      if (req.method === "PUT") {
        if (Number(req.headers["x-file-offset"]) !== offset) return status(offset, "open");
        const parts: Buffer[] = [];
        for await (const bytes of req as AsyncIterable<Buffer>) {
          end += bytes.length;
          if (end > size || end - offset > block) return reply(413, "block-overflow");
          parts.push(bytes);
        }
        if (end === offset && end < size) return reply(400, "empty-block");
        if (!store.tokenMatches(device, generation)) return reply(401, "revoked");
        const file = await open(part, offset === 0 ? "w" : "r+", 0o600);
        try {
          if ((await file.stat()).size < offset) return reply(409, "missing-block");
          await file.truncate(offset);
          const data = Buffer.concat(parts);
          let n = 0;
          while (n < data.length) {
            const { bytesWritten } = await file.write(data, n, data.length - n, offset + n);
            if (!bytesWritten) throw Error("write failed");
            n += bytesWritten;
          }
          await file.sync();
        } finally {
          await file.close();
        }
      } else if (size === 0 && !existsSync(path)) {
        const empty = await open(part, "w", 0o600);
        await empty.close();
      }
      return store.transaction(() => {
        if (!store.tokenMatches(device, generation)) return reply(401, "revoked");
        if (end === size || existsSync(path)) {
          // A crash after rename but before commit is recovered by the next offer.
          if (!existsSync(path)) {
            if (statSync(part).size !== size) return reply(409, "size-mismatch");
            renameSync(part, path);
          }
          if (statSync(path).size !== size) return reply(409, "size-mismatch");
          if (dest === "pa.chat")
            store.addFile({ id, path, name, mime, kind: kindOf(mime), device, size, created: now() });
          store.run("UPDATE hub_transfer SET offset=size,state='committed',touched=? WHERE id=?", now(), id);
          return status(size, "committed");
        }
        store.run("UPDATE hub_transfer SET offset=?,touched=? WHERE id=?", end, now(), id);
        return status(end, "open");
      });
    } finally {
      this.busy.delete(id);
    }
  }
}

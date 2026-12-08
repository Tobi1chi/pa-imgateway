import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, open, rename, rm, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { MIME } from "./frames.ts";
import type { FileRow, Store } from "./store.ts";
import type { Attachment } from "./types.ts";

export class TooLarge extends Error {}

export function kindOf(mime: string): FileRow["kind"] {
  return mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "voice" : "file";
}

export function cleanMime(raw: string | undefined): string {
  const mime = raw?.split(";", 1)[0].trim().toLowerCase();
  return mime && MIME.test(mime) ? mime : "application/octet-stream";
}

/** X-File-Name may be percent-encoded so non-ASCII names survive HTTP headers. */
export function cleanName(raw: string | string[] | undefined): string | null {
  if (typeof raw !== "string" || !raw) return null;
  let name = raw;
  try { name = decodeURIComponent(raw); } catch { /* keep the raw header */ }
  name = basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
  return name && name !== "." && name !== ".." ? name : null;
}

export class FileStore {
  readonly dir: string;
  readonly store: Store;
  readonly now: () => number;
  constructor(stateDir: string, store: Store, now: () => number) {
    this.dir = join(stateDir, "files");
    this.store = store;
    this.now = now;
  }

  private async prepare() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const id = randomBytes(16).toString("base64url");
    return { id, path: join(this.dir, id), partial: join(this.dir, `.${id}.part`) };
  }

  /** Streams an upload to disk, enforcing the size limit while reading. */
  async upload(device: string, req: IncomingMessage, maxBytes: number): Promise<FileRow> {
    const { id, path, partial } = await this.prepare();
    let size = 0;
    try {
      const counter = async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > maxBytes) throw new TooLarge();
          yield chunk;
        }
      };
      await pipeline(req, counter, createWriteStream(partial, { mode: 0o600 }));
      const handle = await open(partial, "r");
      try { await handle.sync(); } finally { await handle.close(); }
      await rename(partial, path);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
    const mime = cleanMime(req.headers["content-type"]);
    const row: FileRow = { id, device, kind: kindOf(mime), mime, name: cleanName(req.headers["x-file-name"]), size, path, created: this.now() };
    this.store.addFile(row);
    return row;
  }

  /** Copies an outbound gateway attachment so the phone can fetch it after the gateway cleans up. */
  async publish(device: string, attachment: Attachment): Promise<FileRow> {
    const { id, path } = await this.prepare();
    await copyFile(attachment.path, path);
    const { size } = await stat(path);
    const mime = cleanMime(attachment.mime);
    const row: FileRow = { id, device, kind: attachment.kind, mime, name: attachment.name ?? basename(attachment.path), size, path, created: this.now() };
    this.store.addFile(row);
    return row;
  }

  async remove(paths: string[]) {
    await Promise.all(paths.map(path => rm(path, { force: true }).catch(() => {})));
  }
}

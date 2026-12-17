import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decryptFile } from "@wecom/aibot-node-sdk";
import type { Options } from "./config.ts";
import type { Media } from "./protocol.ts";
import type { Attachment } from "./types.ts";

const mb = 1024 * 1024;
const imageTypes = new Set(["image/png", "image/jpeg", "image/gif"]);

export function sniff(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (bytes.toString("ascii", 4, 8) === "ftyp") return "video/mp4";
  if (bytes.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  if (bytes.toString("ascii", 0, 6) === "#!AMR\n") return "audio/amr";
  if (bytes.toString("ascii", 0, 4) === "PK\x03\x04") return "application/zip";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 42, 0])) ||
      bytes.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0, 42]))) return "image/tiff";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE") return "audio/wav";
  if (bytes.toString("ascii", 0, 4) === "OggS") return "application/ogg";
}

function textMime(bytes: Buffer) {
  try {
    const sample = bytes.subarray(0, 8192);
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: sample.length < bytes.length });
    if (decoded && !/[[\p{Cc}&&\p{ASCII}]--[\t\n\r]]/v.test(decoded)) return "text/plain";
  } catch {
    return undefined;
  }
}

function safeName(value: string) {
  const name = basename(value.replaceAll("\\", "/")).replace(/[\p{Cc}&&\p{ASCII}]/gv, "").trim();
  return name && name !== "." && name !== ".." ? name : undefined;
}

function fromDisposition(disposition?: string | null) {
  const utf8 = disposition?.match(/(?:^|;)\s*filename\*=UTF-8'[^']*'([^;]+)/i)?.[1];
  if (utf8) {
    try {
      return safeName(decodeURIComponent(utf8.trim()));
    } catch {
      // Fall through to the ordinary filename parameter.
    }
  }
  const plain = disposition?.match(/(?:^|;)\s*filename=(?:"([^"]*)"|([^;]+))/i);
  if (!plain) return utf8 && safeName(utf8);
  let name = plain[1] ?? plain[2];
  // Fetch exposes the original HTTP header bytes as Latin-1 code points.
  if (/\P{ASCII}/u.test(name) && !/[\u0100-\u{10ffff}]/u.test(name)) {
    try {
      name = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(name, "latin1"));
    } catch {
      // Keep the original name if its bytes are not valid UTF-8.
    }
  }
  try {
    name = decodeURIComponent(name);
  } catch {
    // Keep malformed percent escapes as written.
  }
  return safeName(name);
}

export interface MediaSource { kind: "image" | "file" | "video"; value: Media }

class TooLarge extends Error {}

async function fetchMedia(media: MediaSource, options: Options, signal: AbortSignal): Promise<Attachment> {
  if (!media.value.url) throw new Error("缺少下载地址");
  const cap = options.maxDownloadBytes + (media.value.aeskey ? 32 : 0);
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(options.timings.downloadTimeoutMs)]);
  const response = await fetch(media.value.url, { signal: combined });
  if (!response.ok || !response.body) {
    controller.abort();
    throw new Error("下载失败");
  }
  if (Number(response.headers.get("content-length") ?? 0) > cap) {
    controller.abort();
    throw new TooLarge();
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        controller.abort();
        throw new TooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const raw = Buffer.concat(chunks, total);
  const data = media.value.aeskey ? decryptFile(raw, media.value.aeskey) : raw;
  if (data.length > options.maxDownloadBytes) throw new TooLarge();
  signal.throwIfAborted();

  const mime = media.kind === "video" ? "video/mp4" : sniff(data) ?? textMime(data) ?? "application/octet-stream";
  const dir = join(options.dataDir, "media");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const reported = media.value.filename ?? media.value.name;
  const name = fromDisposition(response.headers.get("content-disposition")) || (reported && safeName(reported))
    || (({ "image/png": "图片.png", "image/jpeg": "图片.jpg", "image/gif": "图片.gif", "video/mp4": "视频.mp4" } as Record<string, string>)[mime])
    || "附件";
  const suffix = extname(name).match(/^\.[a-z0-9]{1,12}$/i)?.[0] ?? "";
  const path = join(dir, randomUUID() + suffix);
  await writeFile(path, data, { flag: "wx", mode: 0o600 });
  return { kind: media.kind === "image" ? "image" : "file", path, mime, name };
}

export async function download(media: MediaSource, options: Options, signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    try {
      return { attachment: await fetchMedia(media, options, signal) };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TooLarge || !media.value.url || attempt === 2) {
        const original = media.value.filename ?? media.value.name;
        const kind = { image: "图片", file: "文件", video: "视频" }[media.kind];
        const name = original ? safeName(original) ?? kind : kind;
        return { note: `[${name}${error instanceof TooLarge ? "超过下载上限" : "下载失败"}，请重新发送。]` };
      }
      await delay(250 * 2 ** attempt, undefined, { signal });
    }
  }
}

export interface Upload { path: string; name: string; type: "file" | "image" | "voice" | "video" }

export async function inspectAttachment(attachment: Attachment): Promise<Upload> {
  const file = await open(attachment.path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 5 || stat.size > 20 * mb) throw new Error("附件必须是 5 字节至 20 MB 的文件。");
    const bytes = Buffer.alloc(16);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const mime = sniff(bytes.subarray(0, bytesRead));
    let type: Upload["type"] = "file";
    if (attachment.kind === "image" && mime && imageTypes.has(mime) && stat.size <= 10 * mb) type = "image";
    if (attachment.kind === "voice" && mime === "audio/amr" && stat.size <= 2 * mb) type = "voice";
    if (attachment.kind === "file" && attachment.mime === "video/mp4" && mime === "video/mp4" && stat.size <= 10 * mb) type = "video";
    const name = safeName(attachment.name ?? attachment.path) ?? "附件";
    return { path: attachment.path, name, type };
  } finally {
    await file.close();
  }
}

export async function readUpload(upload: Upload) {
  const file = await open(upload.path, "r");
  try {
    const cap = (upload.type === "voice" ? 2 : upload.type === "file" ? 20 : 10) * mb;
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 5 || stat.size > cap) throw new Error("附件已变更，请重新选择。");
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("附件已变更，请重新选择。");
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

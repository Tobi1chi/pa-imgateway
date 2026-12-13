import { constants, createWriteStream } from "node:fs";
import { mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ApiError, asApiError, failure, IM, messagePath, type DownloadResponse, type FeishuHttp } from "./http.ts";
import { obj, str, type Resource } from "./inbound.ts";
import { delay, MediaTransfer, MiB } from "./timing.ts";
import type { Attachment } from "./types.ts";

class TooLarge extends Error {
  readonly bytes?: number;
  constructor(bytes?: number) {
    super("Attachment exceeds download limit");
    this.bytes = bytes;
  }
}
const localFileErrors = new Set(["EACCES", "EPERM", "ENOENT", "ENOSPC", "EISDIR", "EIO"]);
const downloadFailures: Record<number, string> = {
  234038: "这条消息设为保密，或群聊开启了防泄密，飞书禁止下载。",
  234003: "该附件资源不属于这条消息。",
  234004: "机器人不在此群，请先把它加入群聊。",
  234037: "附件超过飞书的 100 MB 下载上限。",
  234009: "飞书暂不支持下载外部群中的消息附件。",
  230110: "原消息已被删除。",
};

export function safeName(name: string, fallback: string, inferredExtension = ""): string {
  const clean = basename(name.replaceAll("\\", "/")).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>:"|?*]/gu, "_").trim();
  if (!clean || /^\.+$/.test(clean)) return fallback;
  const originalExtension = extname(clean);
  const validExtension = /^\.[a-z0-9]{1,10}$/i.test(originalExtension);
  const suffix = validExtension ? originalExtension : inferredExtension;
  const stem = validExtension ? clean.slice(0, -originalExtension.length) : clean;
  let bytes = Buffer.byteLength(suffix);
  let trimmed = "";
  for (const char of Array.from(stem).slice(0, 70 - suffix.length)) {
    bytes += Buffer.byteLength(char);
    if (bytes > 240) break;
    trimmed += char;
  }
  return trimmed + suffix;
}

function attachmentLabel(name: string | undefined, kind: Resource["kind"]): string {
  const fallback = kind === "image" ? "图片" : kind === "voice" ? "语音" : "附件";
  return `《${safeName(name ?? "", fallback).replace(/[\\`*_\[\]~]/g, "\\$&")}》`;
}

function fileSize(bytes: number): string {
  const inMB = bytes >= MiB;
  const amount = bytes / (inMB ? MiB : 1024);
  return `${Math.round(amount * 10) / 10} ${inMB ? "MB" : "KB"}`;
}

function oversizeNote(label: string, action: "下载" | "上传", limit: number, bytes?: number): string {
  const max = fileSize(limit);
  const actual = bytes === undefined ? undefined : fileSize(bytes);
  if (actual === max) return `${label}略大于 ${max}，没有${action}。`;
  return `${label}${actual === undefined ? "" : `${actual}，`}超过 ${max}，没有${action}。`;
}

function headerName(disposition: string): string {
  const encoded = /filename\*=UTF-8''([^;\s]+)/i.exec(disposition)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return "";
    }
  }
  return /filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(disposition)?.slice(1).find(Boolean) ?? "";
}

const imageExtension: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg",
  "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp", "image/tiff": "tiff",
  "image/heic": "heic", "image/x-icon": "ico", "image/avif": "avif" };

function imageMime(prefix: Buffer, name: string): string | undefined {
  const extension = name.toLowerCase().split(".").at(-1);
  const hex = prefix.toString("hex");
  if (hex.startsWith("89504e470d0a1a0a")) return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (hex.startsWith("47494638")) return "image/gif";
  if (hex.startsWith("424d")) return "image/bmp";
  if (hex.startsWith("49492a00") || hex.startsWith("4d4d002a")) return "image/tiff";
  if (hex.startsWith("00000100")) return "image/x-icon";
  if (prefix.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  const brand = prefix.toString("ascii", 4, 12);
  if (brand === "ftypavif" || brand === "ftypavis") return "image/avif";
  if (brand === "ftypheic" || brand === "ftypheix") return "image/heic";
  if (extension === "jpeg") return "image/jpeg";
  return Object.keys(imageExtension).find(mime => imageExtension[mime] === extension);
}

export async function download(http: FeishuHttp, base: string, seq: number, index: number, id: string,
  resource: Resource, limit: number): Promise<{ attachment?: Attachment; note?: string }> {
  const details = { name: resource.name };
  for (let attempt = 1; ; attempt++) {
    const transfer = new MediaTransfer(http.signal, http.stallMs, limit);
    try {
      const attachment = await downloadOnce(http, base, seq, index, id, resource, limit, details, transfer).finally(() => transfer.close());
      http.succeeded("download");
      return { attachment };
    } catch (error) {
      http.signal.throwIfAborted();
      const label = attachmentLabel(details.name, resource.kind);
      if (error instanceof TooLarge) {
        return { note: oversizeNote(label, "下载", limit, error.bytes) };
      }
      const mapped = http.reportFailure("download", error);
      const localFailure = !!mapped.transportCode && localFileErrors.has(mapped.transportCode);
      const isNetwork = !localFailure && (mapped.result.reason === "network" || mapped.result.reason === "unknown");
      const retry = mapped.code === 234019 || isNetwork || mapped.result.reason === "rate-limited";
      if (attempt === 2 || !retry) {
        const detail = mapped.permission ?? downloadFailures[mapped.code] ??
          (mapped.code === 234019 ? "飞书暂时无法读取应用的权限信息。" :
            isNetwork ? "网络或飞书服务暂时不可用，请稍后重发这条消息。" :
            mapped.result.reason === "rate-limited" ? "飞书下载限流，请稍后重发这条消息。" :
            localFailure ? "无法写入本地附件目录，请检查磁盘空间和目录权限。" :
            "请在飞书原消息中查看附件。");
        return { note: `${label}下载失败。${detail}` };
      }
      if (mapped.transportCode !== "timeout") await delay(Math.min(2_000, mapped.result.retryAfterMs ?? 100), http.signal);
    }
  }
}

async function downloadOnce(http: FeishuHttp, base: string, seq: number, index: number, id: string,
  resource: Resource, limit: number, details: { name?: string }, transfer: MediaTransfer): Promise<Attachment> {
  const dir = join(base, "files", String(seq));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { stream, headers, status, recovered } = await http.request<DownloadResponse>(
    "GET", `${messagePath(id)}/resources/${encodeURIComponent(resource.key)}`, {
      params: { type: resource.kind === "image" ? "image" : "file" }, download: true, transfer,
    },
  );
  details.name = resource.name || headerName(str(headers["content-disposition"])) || details.name;
  const size = Number(headers["content-length"]);
  if (size > limit) {
    stream.destroy();
    reportOversize(http, status);
    throw new TooLarge(size);
  }
  if (Number.isFinite(size) && size >= 0) transfer.setExpectedBytes(size);
  let mime = resource.kind === "voice" ? "audio/opus" :
    str(headers["content-type"]).split(";")[0].trim().toLowerCase() || "application/octet-stream";
  const temporary = join(dir, `.${index}.partial`);
  let bytes = 0;
  let prefix = Buffer.alloc(0);
  const bound = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > limit) callback(new TooLarge());
      else {
        if (resource.kind === "image" && !imageExtension[mime] && prefix.length < 16) {
          prefix = Buffer.concat([prefix, chunk.subarray(0, 16 - prefix.length)]);
        }
        callback(null, chunk);
      }
    },
  });
  try {
    await pipeline(stream, bound, createWriteStream(temporary, { mode: 0o600, flags: "wx" }), {
      signal: transfer.signal,
    });
    if (resource.kind === "image" && !imageExtension[mime]) mime = imageMime(prefix, details.name ?? "") ?? mime;
    const suffix = resource.kind === "voice" ? ".ogg" : resource.kind === "image" ? `.${imageExtension[mime] ?? "img"}` : "";
    const fallback = (resource.kind === "voice" ? "voice" : resource.kind === "image" ? "image" : "attachment") + suffix;
    const name = safeName(details.name ?? "", fallback, suffix);
    const path = join(dir, `${index}-${name}`);
    await rename(temporary, path);
    if (recovered) http.reportFailure("download", recovered);
    return { kind: resource.kind, path, name, mime };
  } catch (error) {
    await unlink(temporary).catch(() => {});
    if (error instanceof TooLarge) {
      reportOversize(http, status);
      throw error;
    }
    throw http.reportFailure("download", transfer.signal.aborted ? transfer.signal.reason : error, status);
  }
}

function reportOversize(http: FeishuHttp, status: number): void {
  const error = new ApiError(failure("unsupported", "附件超过本地下载上限。"));
  error.transportCode = "FILE_TOO_LARGE";
  http.reportFailure("download", error, status);
}

export interface Uploaded {
  msg_type: "image" | "file" | "audio";
  content: string;
}

async function withAttachment<T>(attachment: Attachment, use: (file: FileHandle, size: number) => Promise<T>): Promise<T> {
  try {
    const file = await open(attachment.path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error("附件不是普通文件");
      const limit = 30 * MiB;
      if (!stat.size || stat.size > limit) {
        const detail = stat.size
          ? oversizeNote(attachmentLabel(attachment.name || attachment.path, attachment.kind), "上传", limit, stat.size)
          : "没有上传空附件。";
        const error = new ApiError(failure("unsupported", detail));
        error.transportCode = "FILE_SIZE_LIMIT";
        throw error;
      }
      return await use(file, stat.size);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const mapped = asApiError(error);
    const unreadable = new ApiError(failure("unsupported", "无法读取要发送的附件，请检查文件路径和权限。"));
    unreadable.transportCode = mapped.transportCode ?? "FILE_UNREADABLE";
    throw unreadable;
  }
}

export function checkAttachment(http: FeishuHttp, attachment: Attachment): Promise<void> {
  return withAttachment(attachment, async () => {}).catch(error => {
    throw http.reportFailure(attachment.kind === "image" ? "image" : "file", error);
  });
}

// Upload type and key mapping adapted from @larksuite/channel 0.7.1 (MIT), see NOTICE.
export async function upload(http: FeishuHttp, attachment: Attachment): Promise<Uploaded> {
  const bytes = await withAttachment(attachment, async (handle, size) => {
    const buffer = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      http.signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, Math.min(MiB, buffer.length - offset), null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) {
      const error = new ApiError(failure("unsupported", "附件读取时大小发生变化，请重新选择文件。"));
      error.transportCode = "FILE_SIZE_CHANGED";
      throw error;
    }
    return buffer.subarray(0, offset);
  }).catch(error => {
    throw http.reportFailure(attachment.kind === "image" ? "image" : "file", error);
  });
  const name = safeName(attachment.name || attachment.path, "attachment");
  const file = new File([bytes], name, { type: attachment.mime || "application/octet-stream" });
  const image = attachment.kind === "image" && file.size <= 10 * MiB;
  const opus = attachment.kind === "voice" && (/audio\/(?:ogg|opus)/i.test(attachment.mime) || /\.(?:ogg|opus)$/i.test(name));
  const keyField = image ? "image_key" : "file_key";
  const transfer = new MediaTransfer(http.signal, http.stallMs, file.size);
  let response: unknown;
  try {
    response = await http.request("POST", `${IM}/${image ? "images" : "files"}`, {
      data: image ? { image_type: "message", image: file } :
        { file_type: opus ? "opus" : "stream", file_name: name, file },
      multipart: true, transfer,
    });
  } catch (error) {
    const api = asApiError(error);
    if (api.result.reason !== "unknown") throw api;
    throw new ApiError(failure("network", "飞书附件上传中断，请稍后重试。"));
  } finally {
    transfer.close();
  }
  const key = str(obj(obj(response).data)[keyField]);
  return { msg_type: image ? "image" : opus ? "audio" : "file", content: JSON.stringify({ [keyField]: key }) };
}

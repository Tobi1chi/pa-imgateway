import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { botRequest, checkBot, HttpError, request, type MediaFields } from "./api.ts";
import { ensureDir, pause, trustedUrl, type WeixinAccount, type WeixinConfig } from "./config.ts";
import type { Attachment } from "./contract.ts";

export class LocalMediaError extends Error {}
class PermanentDownloadError extends Error {}

function cdnUrl(base: string, endpoint: string, query: Record<string, string>): string {
  const url = new URL(endpoint, base.replace(/\/+$/, "") + "/");
  url.search = new URLSearchParams(query).toString();
  return url.href;
}

function md5(data: Buffer): string {
  return createHash("md5").update(data).digest("hex");
}

function decrypt(ciphertext: Buffer, keyValue: string, hex: boolean): Buffer {
  try {
    let key = Buffer.from(keyValue, hex ? "hex" : "base64");
    if (!hex && /^[a-f\d]{32}$/i.test(key.toString("ascii"))) key = Buffer.from(key.toString("ascii"), "hex");
    if (hex && !/^[a-f\d]{32}$/i.test(keyValue)) throw new Error();
    const decipher = createDecipheriv("aes-128-ecb", key, null);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new PermanentDownloadError("解密失败。微信对重复发送的文件有已知问题，改个名字再发一次。");
  }
}

async function download(url: string, limit: number, timeout: number, signal: AbortSignal): Promise<Buffer> {
  const idle = new AbortController();
  let timer = setTimeout(() => idle.abort(), timeout);
  try {
    const response = await request(url, { signal: AbortSignal.any([signal, idle.signal]) });
    if (Number(response.headers["content-length"]) > limit) {
      response.destroy();
      throw new PermanentDownloadError("附件太大");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), timeout);
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > limit) throw new PermanentDownloadError("附件太大");
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), timeout);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally {
    clearTimeout(timer);
  }
}

const extensions: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
  ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".tif": "image/tiff",
  ".heic": "image/heic", ".avif": "image/avif",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json",
  ".pdf": "application/pdf", ".zip": "application/zip", ".gz": "application/gzip", ".mp4": "video/mp4",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".silk": "audio/silk", ".wav": "audio/wav", ".mp3": "audio/mpeg", ".ogg": "audio/ogg",
};

function mimeType(data: Buffer, name: string): string {
  const ascii = (start: number, end: number) => data.toString("ascii", start, end);
  const ext = extensions[extname(name).toLowerCase()];
  if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
  if (ascii(0, 5) === "%PDF-") return "application/pdf";
  if (ascii(0, 2) === "BM") return "image/bmp";
  if (ascii(0, 4) === "OggS") return "audio/ogg";
  if (ascii(0, 3) === "ID3") return "audio/mpeg";
  if (ascii(4, 8) === "ftyp") return /^(?:avif|heic)$/.test(ascii(8, 12)) ? "image/" + ascii(8, 12) : "video/mp4";
  if (data.subarray(0, 4).equals(Buffer.from("504b0304", "hex"))) return ext?.includes("openxmlformats") ? ext : "application/zip";
  return ext ?? "application/octet-stream";
}

function filename(value: string, fallback: string): string {
  const clean = basename(value.replaceAll("\\", "/")).replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  if (!clean || clean === "." || clean === "..") return fallback;
  const ext = extname(clean);
  return [...(ext ? clean.slice(0, -ext.length) : clean)].slice(0, 55).join("") + [...ext].slice(0, 16).join("");
}

async function silkToWav(data: Buffer, maxBytes: number): Promise<Buffer | undefined> {
  try {
    const rate = 24_000;
    const { decode } = await import("silk-wasm");
    const pcm = (await decode(data, rate)).data;
    if (!pcm.length || pcm.length + 44 > maxBytes) return;
    const wav = Buffer.alloc(44 + pcm.length);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(pcm.length, 40);
    wav.set(pcm, 44);
    return wav;
  } catch {
    return;
  }
}

export async function receiveMedia(fields: MediaFields, kind: Attachment["kind"] | "video", dir: string,
  config: WeixinConfig, signal: AbortSignal): Promise<Attachment> {
  const media = fields.media;
  const url = trustedUrl(media?.full_url, config) ?? (media?.encrypt_query_param
    ? cdnUrl(config.cdnBaseUrl, "download", { encrypted_query_param: media.encrypt_query_param }) : undefined);
  if (!url) throw new PermanentDownloadError("缺少可信的下载地址");
  const imageKey = kind === "image" && fields.aeskey;
  const key = imageKey || media?.aes_key;
  if (!key && kind !== "image") throw new PermanentDownloadError("缺少解密密钥");

  let data: Buffer;
  for (let attempt = 1; ; attempt++) {
    try {
      const limit = key ? (Math.floor(config.maxMediaBytes / 16) + 1) * 16 : config.maxMediaBytes;
      const received = await download(url, limit, config.mediaIdleTimeoutMs, signal);
      data = key ? decrypt(received, key, !!imageKey) : received;
      if (data.length > config.maxMediaBytes) throw new PermanentDownloadError("附件太大");
      if (kind === "file" && fields.md5 && md5(data) !== fields.md5.toLowerCase()) {
        throw new PermanentDownloadError("文件校验失败");
      }
      break;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PermanentDownloadError) throw error;
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        throw new PermanentDownloadError(`下载服务返回 HTTP ${error.status}`);
      }
      if (attempt === 3) throw new PermanentDownloadError("下载失败或超时");
      await pause(attempt * 100, signal);
    }
  }

  let name = filename(fields.file_name ?? "", kind === "video" ? "视频.mp4" : "附件");
  let mime = kind === "video" ? "video/mp4" : mimeType(data, name);
  if (kind === "image" && name === "附件") {
    name = "图片" + (Object.keys(extensions).find((ext) => extensions[ext] === mime) ?? "");
  }
  if (kind === "voice") {
    const wav = await silkToWav(data, config.maxMediaBytes);
    if (wav) data = wav;
    mime = wav ? "audio/wav" : "audio/silk";
    name = wav ? "语音.wav" : "语音.silk";
  }
  signal.throwIfAborted();
  const target = ensureDir(dir);
  const extension = extname(name);
  for (let suffix = 0; ; suffix++) {
    const base = extension ? name.slice(0, -extension.length) : name;
    const path = join(target, suffix ? `${base}-${suffix}${extension}` : name);
    try {
      await writeFile(path, data, { flag: "wx", mode: 0o600 });
      return { kind: kind === "video" ? "file" : kind, name, path, mime,
        ...(kind === "voice" && fields.text ? { transcript: fields.text } : {}) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new PermanentDownloadError("无法保存附件");
    }
  }
}

export async function readMedia(attachment: Attachment, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  try {
    const info = await stat(attachment.path);
    if (!info.isFile()) throw new LocalMediaError("附件路径不是文件。");
    if (info.size > maxBytes) throw new LocalMediaError("附件太大。");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of createReadStream(attachment.path, { signal }) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw new LocalMediaError("附件太大。");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof LocalMediaError) throw error;
    throw new LocalMediaError("无法读取附件，请检查文件路径和权限。");
  }
}

export function downloadFailure(error: unknown): string {
  return error instanceof PermanentDownloadError ? error.message : "无法保存附件";
}

export async function uploadMedia(attachment: Attachment, data: Buffer, conversation: string,
  account: WeixinAccount, config: WeixinConfig, signal: AbortSignal): Promise<object> {
  const name = filename(attachment.name || attachment.path, "附件");
  const detected = mimeType(data, name);
  const mime = detected === "application/octet-stream" ? attachment.mime : detected;
  const image = attachment.kind === "image" && /^(?:image\/(?:jpeg|png|gif|webp))$/.test(mime);
  const key = randomBytes(16);
  const aeskey = key.toString("hex");
  const filekey = randomBytes(16).toString("hex");
  const cipher = createCipheriv("aes-128-ecb", key, null);
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  const response = await botRequest(account, config, "getuploadurl", {
    media_type: image ? 1 : 3, to_user_id: conversation, filekey, aeskey,
    rawsize: data.length, rawfilemd5: md5(data), filesize: ciphertext.length, no_need_thumb: true,
  }, signal);
  checkBot(response);
  const url = trustedUrl(response.upload_full_url, config) ?? (response.upload_param
    ? cdnUrl(config.cdnBaseUrl, "upload", { encrypted_query_param: response.upload_param, filekey }) : undefined);
  if (!url) throw new Error("微信没有返回可信的上传地址。");

  const uploadTimeout = config.mediaIdleTimeoutMs + Math.ceil(ciphertext.length * 1_000 / (32 * 1024));
  for (let attempt = 1; ; attempt++) {
    try {
      const uploaded = await request(url, {
        method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: ciphertext,
        signal: AbortSignal.any([signal, AbortSignal.timeout(uploadTimeout)]),
      });
      const param = uploaded.headers["x-encrypted-param"];
      uploaded.destroy();
      if (uploaded.statusCode !== 200 || typeof param !== "string" || !param.trim()) throw new Error("媒体上传回执无效。");
      const media = { aes_key: Buffer.from(aeskey).toString("base64"), encrypt_query_param: param, encrypt_type: 1 };
      return image ? { type: 2, image_item: { media, mid_size: ciphertext.length } }
        : { type: 4, file_item: { media, file_name: name, len: String(data.length) } };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HttpError) {
        error.cdn = true;
        if (error.status >= 400 && error.status < 500) throw error;
      }
      if (attempt === 3) throw error;
      await pause(attempt * 100, signal);
    }
  }
}

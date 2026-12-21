import { fail as invariantFailure } from "node:assert/strict";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { type FileStore, TooLarge } from "./files.ts";
import { Transfers } from "./transfers.ts";
import { parseDevice } from "./frames.ts";
import { hashToken, newToken, normalizeCode } from "./pairing.ts";
import type { Store } from "./store.ts";
import type { Binder, Device, Logger, Settings, WebRoute } from "./types.ts";

export const PATHS = { ws: "/pa-app/ws", pair: "/pa-app/pair", files: "/pa-app/files", avatar: "/pa-app/avatar", call: "/pa-app/call" } as const;
const MAX_JSON = 16 * 1024;
const FILE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_JSON) throw new TooLarge();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function bearer(req: IncomingMessage): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
  return match?.[1];
}

function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}

export interface HttpOptions {
  store: Store;
  files: FileStore;
  transfers?: Transfers;
  settings: Settings;
  avatarPath: string;
  binder?: Binder;
  logger?: Logger;
  now: () => number;
  /** Called after a device (re)pairs, so a connection holding the replaced token is closed. */
  paired(device: Device): void;
  respondToCall?(device: string, key: string, answer: boolean): string | boolean;
  startVoiceCall?(): string | undefined;
  startRemoteVoiceCall?(): { url: string } | { error: "busy" | "unavailable" };
}

/** Throttles wrong pairing codes: ten misses a minute, then 429 until the window passes. */
class Throttle {
  private misses: number[] = [];
  private readonly now: () => number;
  constructor(now: () => number) { this.now = now; }
  blocked() {
    const since = this.now() - 60_000;
    this.misses = this.misses.filter(at => at > since);
    return this.misses.length >= 10;
  }
  miss() { this.misses.push(this.now()); }
}

export function agentInfo(settings: Settings, avatarPath: string) {
  return async () => {
    const version = await stat(avatarPath).then(info => `?v=${Math.trunc(info.mtimeMs)}`, () => "");
    return { name: settings.agentName, avatarUrl: `${settings.publicUrl ?? ""}${PATHS.avatar}${version}` };
  };
}

export function httpRoutes(options: HttpOptions): WebRoute[] {
  const { store, files, settings, now } = options;
  const throttle = new Throttle(now);
  const agent = agentInfo(settings, options.avatarPath);

  const authenticate = (req: IncomingMessage, res: ServerResponse): Device | undefined => {
    const token = bearer(req);
    const device = token ? store.deviceByToken(hashToken(token)) : undefined;
    if (!device) {
      res.setHeader("www-authenticate", "Bearer");
      json(res, 401, { error: "unauthorized" });
    }
    return device;
  };
  const guard = (handler: WebRoute["handler"]): WebRoute["handler"] => async (req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    try {
      await handler(req, res);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof TooLarge) json(res, 413, { error: "too-large" });
      else if (error instanceof SyntaxError) json(res, 400, { error: "bad-request" });
      else {
        options.logger?.warn("手机通道处理 HTTP 请求时出错。");
        json(res, 500, { error: "internal" });
      }
    }
  };
  const method = (req: IncomingMessage, res: ServerResponse, allowed: string) => {
    if (req.method === allowed) return true;
    res.setHeader("allow", allowed);
    json(res, 405, { error: "method-not-allowed" });
    return false;
  };

  const pair: WebRoute = {
    kind: "exact", path: PATHS.pair,
    handler: guard(async (req, res) => {
      if (!method(req, res, "POST")) return;
      if (throttle.blocked()) return json(res, 429, { error: "rate-limited" });
      const body = await readJson(req) as { code?: unknown; device?: unknown } | null;
      const device = parseDevice(body?.device);
      if (!body || typeof body.code !== "string" || body.code.length > 64 || !device) return json(res, 400, { error: "bad-request" });
      const result = store.redeem(normalizeCode(body.code), now());
      if (result !== "ok") {
        throttle.miss();
        return json(res, result === "expired" ? 410 : 404, { error: result });
      }
      const token = newToken();
      store.saveDevice(device, hashToken(token), now());
      if (options.binder && !options.binder.bind(device)) {
        options.logger?.warn(`手机「${device.name}」已配对，但没写进网关绑定；它第一次发消息时网关会给出配对码。`);
      }
      options.logger?.info(`手机「${device.name}」（${device.platform}）配对成功。`);
      options.paired((store.device(device.id) ?? invariantFailure("Expected store.device")));
      json(res, 200, { token, agent: await agent() });
    }),
  };

  const transfers = options.transfers ?? new Transfers(files);
  const fileRoute: WebRoute = {
    kind: "prefix", path: PATHS.files,
    handler: guard(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://pa-app").pathname;
      const upload = `${PATHS.files}/hub/`;
      if (path.startsWith(upload)) {
        const device = authenticate(req,res);
        if (!device) return;
        if (req.headers["x-pa-remote-device"] !== device.id) return json(res,403,{error:"device-mismatch"});
        if (!["POST","PUT","DELETE"].includes(req.method ?? "")) return json(res,405,{});
        const out=await transfers.handle(req,device.id,hashToken(bearer(req) ?? invariantFailure("Expected authenticated request")),path.slice(upload.length),settings.maxUploadBytes);
        return json(res,out.status,out.body);
      }
      if (path === PATHS.files) {
        if (!method(req, res, "POST")) return;
        const device = authenticate(req, res);
        if (!device) return;
        const length = Number(req.headers["content-length"]);
        if (Number.isFinite(length) && length > settings.maxUploadBytes) {
          res.setHeader("connection", "close");
          return json(res, 413, { error: "too-large" });
        }
        const row = await files.upload(device.id, req, settings.maxUploadBytes);
        return json(res, 200, { id: row.id });
      }
      const id = path.slice(PATHS.files.length + 1);
      if (!method(req, res, "GET")) return;
      const device = authenticate(req, res);
      if (!device) return;
      const row = FILE_ID.test(id) ? store.file(device.id, id) : undefined;
      const info = row && await stat(row.path).catch(() => undefined);
      if (!row || !info?.isFile()) return json(res, 404, { error: "not-found" });
      res.statusCode = 200;
      res.setHeader("content-type", row.mime);
      if(req.headers.range){
        const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
        const start=Number(range?.[1]), end=Math.min(Number(range?.[2]),info.size-1);
        if(!range||!Number.isSafeInteger(start)||start>end||end-start>=256*1024) return json(res,416,{});
        res.statusCode=206;
        res.setHeader("content-range",`bytes ${start}-${end}/${info.size}`);
        res.setHeader("content-length",end-start+1);
        await pipeline(createReadStream(row.path,{start,end}),res);
        return;
      }
      res.setHeader("content-length", info.size);
      res.setHeader("cache-control", "private, max-age=86400");
      if (row.name) res.setHeader("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`);
      await pipeline(createReadStream(row.path), res);
    }),
  };

  const avatar: WebRoute = {
    kind: "exact", path: PATHS.avatar,
    handler: guard(async (req, res) => {
      if (!method(req, res, "GET")) return;
      if (!authenticate(req, res)) return;
      const bytes = await readFile(options.avatarPath).catch(() => undefined);
      const mime = bytes && bytes.length <= 4 * 1024 * 1024 ? imageType(bytes) : undefined;
      if (!bytes || !mime) return json(res, 404, { error: "not-found" });
      res.statusCode = 200;
      res.setHeader("content-type", mime);
      res.setHeader("cache-control", "private, no-cache");
      res.end(bytes);
    }),
  };

  const call: WebRoute = {
    kind: "exact", path: PATHS.call,
    handler: guard(async (req, res) => {
      if (!method(req, res, "POST")) return;
      const device = authenticate(req, res);
      if (!device) return;
      const body = await readJson(req) as { key?: unknown; answer?: unknown; start?: unknown } | null;
      if (body?.start === true) {
        const remoteDevice = req.headers["x-pa-remote-device"];
        if (remoteDevice !== undefined) {
          if (remoteDevice !== device.id || typeof req.headers["x-pa-remote-session"] !== "string") {
            return json(res, 403, { error: "device-mismatch" });
          }
          const started = options.startRemoteVoiceCall?.();
          if (started && "url" in started) return json(res, 200, started);
          return started?.error === "busy"
            ? json(res, 409, { error: "call-busy" })
            : json(res, 503, { error: "voice-unavailable" });
        }
        const url = options.startVoiceCall?.();
        return url ? json(res, 200, { url }) : json(res, 409, { error: "call-unavailable" });
      }
      if (typeof body?.key !== "string" || typeof body.answer !== "boolean") return json(res, 400, { error: "bad-request" });
      const result = options.respondToCall?.(device.id, body.key, body.answer);
      return result ? json(res, 200, typeof result === "string" ? { url: result } : {}) : json(res, 410, { error: "call-unavailable" });
    }),
  };
  return [pair, fileRoute, avatar, call];
}

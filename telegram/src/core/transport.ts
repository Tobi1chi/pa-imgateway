import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { isIP, Socket } from "node:net";
import { Readable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { connect as tlsConnect } from "node:tls";
import { Headers, Response, type RequestInit } from "node-fetch";
import { Api, HttpError, type RawApi } from "grammy";
import { apiUrl, resolveProxy, settings } from "./config.ts";
import type { TelegramAdapterOptions } from "./types.ts";

const connectionErrors = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE", "ENOTCONN",
  "ERR_SOCKET_CLOSED", "ERR_STREAM_PREMATURE_CLOSE"]);
const reusableMethods = new Set(["getUpdates", "getMe", "getFile", "deleteMessage",
  "sendChatAction", "answerCallbackQuery", "getWebhookInfo", "deleteWebhook"]);
export const maxUploadBytes = 50 * 1024 * 1024;
const transferRate = 50 * 1024;
const hostname = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");
const port = (url: URL) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

export class TransportError extends Error {
  readonly beforeSend: boolean;
  readonly proxy: boolean;
  readonly connectionError: boolean;
  constructor(beforeSend = false, proxy = false, connectionError = false) {
    super(proxy ? "连不上 Telegram 代理。" : beforeSend ? "连接还没建立。" : "Telegram 请求未能完成。");
    this.beforeSend = beforeSend;
    this.proxy = proxy;
    this.connectionError = connectionError;
  }
}

export class ApiError extends Error {
  readonly code: number;
  readonly retryAfterMs: number;
  readonly notModified: boolean;
  readonly missingDelete: boolean;
  readonly webhook: boolean;
  readonly fileTooLarge: boolean;
  readonly format: boolean;
  readonly noEditableText: boolean;
  constructor(code: number, description = "", retryAfter?: number) {
    super(`Telegram API 返回 ${code}。`);
    this.code = code;
    this.retryAfterMs = typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0
      ? Math.min(2_147_483_647, Math.ceil(retryAfter * 1000)) : 1_000;
    this.notModified = /message is not modified/i.test(description);
    this.missingDelete = /message to delete not found/i.test(description);
    this.webhook = /webhook/i.test(description);
    this.fileTooLarge = /file is too big|file too large/i.test(description);
    this.format = /entit|parse|format|\bpre\b|unsupported url/i.test(description);
    this.noEditableText = /there is no text in the message to edit/i.test(description);
  }
}

function httpTunnel(proxy: URL, target: URL, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const address = `${target.hostname}:${port(target)}`;
    const headers: http.OutgoingHttpHeaders = { host: address };
    if (proxy.username || proxy.password) {
      const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers["proxy-authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
    }
    const request = (proxy.protocol === "https:" ? https : http).request({
      hostname: hostname(proxy), port: port(proxy), method: "CONNECT", path: address, headers, signal, agent: false,
    });
    request.once("error", reject);
    request.once("connect", (response, socket: Socket, extra) => {
      if (response.statusCode !== 200 || signal.aborted) {
        socket.destroy();
        reject(new TransportError(true, true));
        return;
      }
      if (extra.length) socket.unshift(extra);
      resolve(socket);
    });
    request.end();
  });
}

function socksDestination(target: URL): Buffer {
  const host = hostname(target);
  const family = isIP(host);
  if (family === 4) return Buffer.from([1, ...host.split(".").map(Number)]);
  if (family === 6) {
    const [left, right] = host.split("::");
    const first = left ? left.split(":") : [];
    const last = right ? right.split(":") : [];
    const parts = right === undefined ? first : [...first, ...Array<string>(8 - first.length - last.length).fill("0"), ...last];
    const address = Buffer.alloc(17);
    address[0] = 4;
    parts.forEach((value, index) => { address.writeUInt16BE(Number.parseInt(value, 16), 1 + index * 2); });
    return address;
  }
  const domain = Buffer.from(host);
  if (domain.length > 255) throw new TransportError(true, true);
  return Buffer.concat([Buffer.from([3, domain.length]), domain]);
}

async function socksTunnel(proxy: URL, target: URL, signal: AbortSignal): Promise<Socket> {
  const socket = new Socket();
  // Between SOCKS frames there may be no pending read to consume an error.
  socket.on("error", () => {});
  const read = async (size: number): Promise<Buffer> => {
    while (true) {
      const chunk: Buffer | null = socket.read(size);
      if (chunk && chunk.length >= size) return chunk;
      if (socket.destroyed || socket.readableEnded) throw new TransportError(true, true);
      const cancel = new AbortController();
      const waiting = AbortSignal.any([signal, cancel.signal]);
      try {
        await Promise.race([
          once(socket, "readable", { signal: waiting }),
          once(socket, "end", { signal: waiting }),
          once(socket, "close", { signal: waiting }),
        ]);
      } finally {
        cancel.abort();
      }
    }
  };

  try {
    socket.connect(Number(proxy.port || 1080), hostname(proxy));
    await once(socket, "connect", { signal });
    const useAuth = Boolean(proxy.username || proxy.password);
    socket.write(Buffer.from(useAuth ? [5, 2, 0, 2] : [5, 1, 0]));
    const method = await read(2);
    if (method[0] !== 5 || (method[1] !== 0 && !(method[1] === 2 && useAuth))) {
      throw new TransportError(true, true);
    }
    if (method[1] === 2) {
      const user = Buffer.from(decodeURIComponent(proxy.username));
      const password = Buffer.from(decodeURIComponent(proxy.password));
      if (user.length > 255 || password.length > 255) throw new TransportError(true, true);
      socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]));
      const auth = await read(2);
      if (auth[0] !== 1 || auth[1] !== 0) throw new TransportError(true, true);
    }
    const endpointPort = Buffer.alloc(2);
    endpointPort.writeUInt16BE(port(target));
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), socksDestination(target), endpointPort]));
    const reply = await read(4);
    if (reply[0] !== 5 || reply[1] !== 0) throw new TransportError(true, true);
    const size = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : reply[3] === 3 ? (await read(1))[0] : 0;
    if (!size) throw new TransportError(true, true);
    await read(size + 2);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

async function connect(url: URL, proxy: URL | undefined, signal: AbortSignal): Promise<Socket> {
  let socket: Socket | undefined;
  try {
    signal.throwIfAborted();
    if (proxy) {
      socket = await (proxy.protocol === "socks5h:" ? socksTunnel : httpTunnel)(proxy, url, signal);
    } else {
      socket = new Socket();
      socket.connect(port(url), hostname(url));
      await once(socket, "connect", { signal });
    }
    signal.throwIfAborted();
    if (url.protocol === "https:") {
      const host = hostname(url);
      socket = tlsConnect({ socket, host, servername: isIP(host) ? undefined : host });
      await once(socket, "secureConnect", { signal });
    }
    return socket;
  } catch (error) {
    socket?.destroy();
    throw new TransportError(true, Boolean(proxy), !signal.aborted && errorCode(error) !== "ETIMEDOUT");
  }
}

interface PooledRequest extends http.RequestOptions {
  connectionSignal: AbortSignal;
}

function connectionPool(url: URL, proxy: URL | undefined): http.Agent {
  const Agent = url.protocol === "https:" ? https.Agent : http.Agent;
  const agent = new Agent({ keepAlive: true, timeout: 30_000, maxFreeSockets: 4 });
  agent.createConnection = (options, callback) => {
    const finish = callback as (error: Error | null, socket?: Duplex) => void;
    void connect(url, proxy, (options as PooledRequest).connectionSignal).then(
      socket => finish(null, socket), (error: Error) => finish(error),
    );
    return undefined;
  };
  return agent;
}

async function open(
  url: URL, method: string, headers: http.OutgoingHttpHeaders, body: string | Readable | undefined,
  signal: AbortSignal, proxy: URL | undefined, agent?: http.Agent,
): Promise<http.IncomingMessage> {
  const socket = agent ? undefined : await connect(url, proxy, signal);
  if (signal.aborted) {
    socket?.destroy();
    throw new TransportError(true, Boolean(proxy));
  }
  return new Promise((resolve, reject) => {
    let assigned = Boolean(socket);
    const options: PooledRequest = {
      method, headers, signal, agent, connectionSignal: signal,
      // The Agent expires idle sockets. Active requests use their own deadline.
      timeout: 0,
      ...(socket ? { createConnection: () => socket } : {}),
    };
    const request = (url.protocol === "https:" ? https : http).request(url, options, resolve);
    request.once("socket", () => { assigned = true; });
    request.once("error", error => {
      reject(error instanceof TransportError ? error : new TransportError(!assigned, !assigned && Boolean(proxy),
        !signal.aborted && connectionErrors.has(errorCode(error) ?? "")));
    });
    if (body && typeof body !== "string") {
      body.once("error", () => request.destroy(new TransportError()));
      request.once("close", () => { body.destroy(); });
      body.pipe(request);
    } else {
      request.end(body);
    }
  });
}

async function reuseConnection<T>(
  signal: AbortSignal, agent: http.Agent | undefined, attempt: (pool?: http.Agent) => Promise<T>,
): Promise<T> {
  try {
    return await attempt(agent);
  } catch (error) {
    if (!agent || signal.aborted || !(error instanceof TransportError && error.connectionError)) throw error;
    return attempt();
  }
}

async function withDeadline<T>(outside: AbortSignal, ms: number, task: (signal: AbortSignal) => Promise<T>) {
  outside.throwIfAborted();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref();
  try {
    return await task(AbortSignal.any([outside, controller.signal]));
  } finally {
    clearTimeout(timer);
  }
}

export type GrammySignal = NonNullable<Parameters<RawApi["sendMessage"]>[1]>;

interface FetchInit {
  signal?: RequestInit["signal"];
  method?: string;
  headers?: http.OutgoingHttpHeaders;
  body?: string | Readable;
}

export class TelegramTransport {
  readonly proxyDescription: string;
  readonly config: ReturnType<typeof settings>;
  private readonly api: RawApi;
  private readonly root: string;
  private readonly token: string;
  private readonly proxy: URL | undefined;
  private readonly pool: http.Agent;

  constructor(options: TelegramAdapterOptions) {
    this.config = settings(options.config);
    let target: URL;
    try {
      target = apiUrl(this.config.apiRoot);
    } catch {
      throw new Error("Telegram 的 apiRoot 格式不对，请在 config.json 中填写 HTTP(S) 地址。");
    }
    const proxy = resolveProxy(options.config, options.env ?? process.env, target);
    this.proxyDescription = proxy.description;
    this.proxy = proxy.url;
    this.pool = connectionPool(target, this.proxy);
    this.root = target.href.replace(/\/+$/, "");
    this.token = options.config.token;
    this.api = new Api(this.token, {
      apiRoot: this.root,
      timeoutSeconds: Math.max(this.config.pollTimeoutSeconds + 6, Math.ceil(this.transferTimeout(maxUploadBytes) / 1000) + 1),
      fetch: async (input, init) => {
        if (typeof input !== "string" && !(input instanceof URL)) throw new TransportError();
        const body = init?.body;
        if (body != null && typeof body !== "string" && !(body instanceof Readable)) throw new TransportError();
        return this.fetchJson(input, { method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)),
          signal: init?.signal ?? undefined, body: body ?? undefined });
      },
    }).raw;
  }

  private fetchJson = async (input: string | URL, init?: FetchInit) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (init?.signal?.aborted) abort();
    init?.signal?.addEventListener("abort", abort);
    try {
      const url = new URL(input);
      const method = url.pathname.split("/").at(-1) ?? "";
      const pooled = reusableMethods.has(method) || method.startsWith("editMessage");
      return await reuseConnection(controller.signal, pooled ? this.pool : undefined,
        agent => this.readApi(url, init, controller.signal, agent));
    } finally {
      init?.signal?.removeEventListener("abort", abort);
      if (init?.body instanceof Readable) init.body.destroy();
    }
  };

  private async readApi(url: URL, init: FetchInit | undefined, signal: AbortSignal, agent?: http.Agent) {
    const headers = { ...init?.headers, connection: agent ? "keep-alive" : "close" };
    const response = await open(url, init?.method ?? "POST", headers, init?.body, signal, this.proxy, agent);
    const status = response.statusCode ?? 0;
    if (status >= 500) {
      response.destroy();
      throw new TransportError();
    }
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of response) chunks.push(chunk);
    } catch (error) {
      throw new TransportError(false, false, status >= 200 && status < 300 &&
        !signal.aborted && connectionErrors.has(errorCode(error) ?? ""));
    }
    const bytes = Buffer.concat(chunks);
    let payload: { ok: boolean; error_code: number; description?: string; parameters?: { retry_after?: number } };
    try {
      payload = JSON.parse(bytes.toString("utf8"));
    } catch {
      // A missing API method may come from an HTTP router instead of the Bot API.
      if (status === 404) throw new ApiError(404);
      throw new TransportError();
    }
    if (payload?.ok === false && Number.isInteger(payload.error_code)) {
      throw new ApiError(payload.error_code, typeof payload.description === "string" ? payload.description : "",
        payload.parameters?.retry_after);
    }
    if (payload?.ok !== true || !("result" in payload) || status < 200 || status >= 300) {
      throw new TransportError();
    }
    return new Response(bytes, { status });
  }

  async call<T>(
    signal: AbortSignal, execute: (api: RawApi, signal: GrammySignal) => Promise<T>,
    timeoutMs = this.config.requestTimeoutMs,
  ): Promise<T> {
    try {
      // grammY types its polyfill, but accepts any signal with abort listeners at runtime.
      return await withDeadline(signal, timeoutMs, request => execute(this.api, request as unknown as GrammySignal));
    } catch (cause) {
      const error = cause instanceof HttpError ? cause.error : cause;
      if (error instanceof ApiError || error instanceof TransportError) throw error;
      throw new TransportError();
    }
  }

  pollTimeout(seconds: number) {
    return seconds * 1000 + Math.min(5_000, this.config.requestTimeoutMs);
  }

  transferTimeout(bytes: number) {
    return this.config.requestTimeoutMs * 4 + Math.ceil(bytes * 1000 / transferRate);
  }

  close() {
    this.pool.destroy();
  }

  diagnosticName(name: string) {
    name = name.replace(/\p{Cc}/gu, "").trim();
    const secrets = [this.token, encodeURIComponent(this.token), this.proxy?.password,
      this.proxy && decodeURIComponent(this.proxy.password)];
    for (const secret of secrets) {
      if (secret) name = name.replaceAll(secret, "[已隐藏]");
    }
    return name;
  }

  async download(filePath: string, destination: string, maxBytes: number, size: number | undefined, signal: AbortSignal) {
    const path = filePath.split("/").map(part => {
      if (!part || part === "." || part === "..") throw new TransportError();
      return encodeURIComponent(part);
    }).join("/");
    const url = new URL(`${this.root}/file/bot${this.token}/${path}`);
    return withDeadline(signal, this.transferTimeout(size ?? maxBytes), request =>
      reuseConnection(request, this.pool, agent => this.readFile(url, destination, maxBytes, request, agent)));
  }

  private async readFile(url: URL, destination: string, maxBytes: number, signal: AbortSignal, agent?: http.Agent) {
    const headers = { connection: agent ? "keep-alive" : "close" };
    const response = await open(url, "GET", headers, undefined, signal, this.proxy, agent);
    if (response.statusCode !== 200) {
      response.destroy();
      throw new ApiError(response.statusCode ?? 0);
    }
    if (Number(response.headers["content-length"]) > maxBytes) {
      response.destroy();
      throw new ApiError(413);
    }
    async function* bounded(source: AsyncIterable<Buffer>) {
      let size = 0;
      for await (const chunk of source) {
        size += chunk.length;
        if (size > maxBytes) throw new ApiError(413);
        yield chunk;
      }
    }
    try {
      await pipeline(response, bounded, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
    } catch (error) {
      await unlink(destination).catch(() => {});
      if (!signal.aborted && connectionErrors.has(errorCode(error) ?? "")) {
        throw new TransportError(false, false, true);
      }
      throw error;
    }
  }
}

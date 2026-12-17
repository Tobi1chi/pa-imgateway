import axios, { AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { Client, CTenantAccessToken, Domain } from "@larksuiteoapi/node-sdk";
import { Agent as HttpAgent, ClientRequest } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { Readable } from "node:stream";
import type { FeishuConfig, SendResult } from "./types.ts";
import { obj, str } from "./inbound.ts";
import { identifyOperation, permissionDetail, transportCode, type Diagnostics, type Operation } from "./diagnostics.ts";
import { DEFAULT_STALL_MS, type MediaTransfer } from "./timing.ts";

export const IM = "/open-apis/im/v1";
export const messagePath = (id: string) => `${IM}/messages/${encodeURIComponent(id)}`;
export const loginDetail = "请到飞书/Lark 开发者后台核对 App ID 和 App Secret，确认应用与机器人已启用并发布，然后在「事件与回调」启用长连接接收。";
const expired = new Set([99991661, 99991663, 99991664, 99991668, 20005]);
const auth = new Set([403, 514, 10003, 10005, 10012, 10013, 10014, 10015, 20002, 230006]);
const rate = new Set([230020, 99991400]);
const noConnection = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "EADDRNOTAVAIL"]);
const disconnected = new Set(["ECONNRESET", "EPIPE", "ERR_SOCKET_CLOSED", "ERR_STREAM_PREMATURE_CLOSE"]);
const tokenPath = "/open-apis/auth/v3/tenant_access_token/internal";
const messagesPath = /\/open-apis\/im\/v1\/messages(?:\/[^/]+\/reply)?$/;
const editPath = /\/open-apis\/im\/v1\/messages\/[^/]+$/;
const reactionPath = /\/open-apis\/im\/v1\/messages\/[^/]+\/reactions$/;
const reactionDeletePath = /\/open-apis\/im\/v1\/messages\/[^/]+\/reactions\/[^/]+$/;

type Failure = Extract<SendResult, { ok: false }>;
type Headers = Record<string, unknown>;

export interface DownloadResponse {
  stream: Readable;
  headers: Headers;
  status: number;
  recovered?: ApiError;
}

export const failure = (reason: Failure["reason"], detail: string): Failure => ({ ok: false, reason, detail });

export class ApiError extends Error {
  readonly result: Failure;
  readonly code: number;
  readonly status: number;
  readonly replyMissing: boolean;
  readonly badContent: boolean;
  transportCode?: string;
  permission?: string;
  reported = false;
  afterReplay = false;

  constructor(result: Failure, code = 0, status = 0, replyMissing = false, badContent = false) {
    super(result.detail);
    this.result = result;
    this.code = code;
    this.status = status;
    this.replyMissing = replyMissing;
    this.badContent = badContent;
  }
}

function retryAfter(headers: Headers): number {
  const reset = Number(headers["x-ogw-ratelimit-reset"]);
  if (Number.isFinite(reset) && reset >= 0 && headers["x-ogw-ratelimit-reset"] !== "") {
    // The gateway normally sends seconds until reset. Also accept epoch seconds/ms.
    if (reset >= 1e12) return Math.max(0, reset - Date.now());
    if (reset >= 1e9) return Math.max(0, reset * 1000 - Date.now());
    return reset * 1000;
  }
  const value = headers["retry-after"];
  if (value !== undefined) {
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const timestamp = Date.parse(String(value));
    if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());
  }
  return 1_000;
}

function responseError(body: unknown, status: number, headers: Headers, operation?: Operation): ApiError {
  const data = obj(body);
  const code = Number(data.code) || 0;
  const description = str(data.msg);
  const permission = permissionDetail(operation, body, code);
  if (permission) {
    const error = new ApiError(failure("auth", permission), code, status);
    error.permission = permission;
    return error;
  }
  if (code === 230027) {
    return new ApiError(failure("auth", "没有权限做这个操作，可能是权限没开或外部群不支持。"), code, status);
  }
  if (status === 429 || rate.has(code)) {
    return new ApiError({ ...failure("rate-limited", "飞书发送太频繁，请稍后重试。"), retryAfterMs: retryAfter(headers) }, code, status);
  }
  if (status >= 500 || status === 408 || code === 230049) {
    return new ApiError(operation === "token" ? failure("network", "暂时无法获取飞书的访问凭证。") :
      failure("unknown", "飞书可能已经收到请求，暂时无法确认结果。"), code, status);
  }
  if (expired.has(code) || auth.has(code) || status === 401 || status === 403) {
    const detail = expired.has(code) ? "飞书访问凭证已失效，请检查应用是否仍可用。" : loginDetail;
    return new ApiError(failure("auth", detail), code, status);
  }
  const details: Record<number, string> = {
    230002: "机器人还不在这个群里，请先把它加入群聊。",
    230013: "收件人不在机器人的可用范围，请在开发者后台调整应用可用范围。",
    230018: "当前群设置限制了机器人操作，请检查群权限。",
    230035: "机器人没有在这个会话里发言的权限，请检查群或租户设置。",
  };
  const replyMissing = status === 404 || [230011, 230019].includes(code) ||
    /(?:recall|withdraw|revok|not exist|not found|撤回|不存在)/i.test(description);
  const badContent = !replyMissing && ([230001, 230025, 230099, 19002, 19036, 20001].includes(code) ||
    code >= 200000 && code < 201000 || code === 0 && status === 400);
  return new ApiError(failure("unsupported", details[code] ??
    (code ? `飞书拒绝了这次操作（错误码 ${code}）。` : "飞书拒绝了这次操作，请检查消息内容和权限。")),
    code, status, replyMissing, badContent);
}

export function asApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  let known = false;
  if (axios.isAxiosError(error)) {
    const code = error.code ?? "";
    const operation = identifyOperation(error.config?.method, error.config?.url);
    if (error.response) return responseError(error.response.data, error.response.status, obj(error.response.headers), operation);
    known = noConnection.has(code) || operation === "token";
  }
  const mapped = new ApiError(known ? failure("network", "暂时连不上飞书，请检查网络后重试。") :
    failure("unknown", "暂时无法确认飞书是否执行了这次操作。"));
  mapped.transportCode = transportCode(error);
  return mapped;
}

export const silentLogger = { info() {}, warn() {}, error() {}, debug() {}, trace() {} };

export function sdkDomain(config: FeishuConfig): string | Domain {
  if (!config.domain || config.domain === "feishu") return Domain.Feishu;
  if (config.domain === "lark") return Domain.Lark;
  return config.domain.replace(/\/+$/, "");
}

interface ReusedSocket {
  bytesRead: number;
  responded: boolean;
}

function observeReuse(agent: HttpAgent, sockets: WeakMap<ClientRequest, ReusedSocket>): void {
  const reuse = agent.reuseSocket.bind(agent);
  agent.reuseSocket = (socket, request) => {
    reuse(socket, request);
    const state = { bytesRead: (socket as NonNullable<ClientRequest["socket"]>).bytesRead, responded: false };
    const response = () => { state.responded = true; };
    request.once("response", response);
    request.once("information", response);
    sockets.set(request, state);
  };
}

export function transport(signal: AbortSignal, timeout: number, reused?: WeakMap<ClientRequest, ReusedSocket>) {
  const keepAlive = !!reused;
  const httpAgent = new HttpAgent({ keepAlive });
  const httpsAgent = new HttpsAgent({ keepAlive });
  if (reused) {
    observeReuse(httpAgent, reused);
    observeReuse(httpsAgent, reused);
    signal.addEventListener("abort", () => {
      httpAgent.destroy();
      httpsAgent.destroy();
    }, { once: true });
  }
  return axios.create({ signal, timeout, maxRedirects: 0, httpAgent, httpsAgent });
}

function replayable(method: string, path: string, data: unknown): boolean {
  if (method === "get") return true;
  if (method === "patch" || method === "put") return editPath.test(path);
  if (method === "delete") return reactionDeletePath.test(path);
  if (method !== "post") return false;
  if (messagesPath.test(path)) return !!str(obj(data).uuid).trim();
  return path.endsWith(tokenPath) || /\/open-apis\/im\/v1\/(?:images|files)$/.test(path) || reactionPath.test(path);
}

function reusedDisconnect(error: unknown, reused: WeakMap<ClientRequest, ReusedSocket>): boolean {
  if (!axios.isAxiosError(error) || error.response || !(error.request instanceof ClientRequest)) return false;
  const request = error.request;
  const state = reused.get(request);
  return request.reusedSocket && !!state && !state.responded && request.socket?.bytesRead === state.bytesRead &&
    (disconnected.has(error.code ?? "") || (!error.code && error.message === "socket hang up"));
}

function reactionAbsent(body: unknown, status: number): boolean {
  const response = obj(body);
  return status === 404 || Number(response.code) === 231011 ||
    /(?:reaction|表情回复).*(?:not found|not exist|不存在)/i.test(str(response.msg));
}

class MultipartFile extends File {
  override stream(): ReturnType<File["stream"]> {
    let offset = 0;
    return new ReadableStream({
      pull: async controller => {
        if (offset === this.size) return controller.close();
        // A File made from one buffer can stream as one giant write. TLS
        // only signals completion when that whole write finishes. Smaller
        // writes expose network backpressure while keeping the body replayable.
        const end = Math.min(this.size, offset + 64 * 1024);
        const bytes = await this.slice(offset, end).arrayBuffer();
        offset = end;
        controller.enqueue(new Uint8Array(bytes));
      },
    });
  }
}

function missingResult(operation: Operation | undefined, body: unknown): Failure | undefined {
  const result = obj(body);
  const data = obj(result.data);
  switch (operation) {
    case "token": return str(result.tenant_access_token) ? undefined :
      failure("auth", "飞书没有返回访问凭证，请检查应用是否可用。");
    case "send":
    case "reply": return str(data.message_id) ? undefined :
      failure("unknown", "飞书没有返回消息 ID，暂时无法确认这条消息是否已发出。");
    case "image":
    case "file": return str(data[operation === "image" ? "image_key" : "file_key"]) ? undefined :
      failure("network", "飞书没有返回附件上传凭证，请稍后重试。");
    case "bot": return str(obj(result.bot ?? data.bot).open_id) ? undefined :
      failure("network", "飞书没有返回机器人标识。");
    case "addReaction": return str(data.reaction_id) ? undefined :
      failure("unknown", "飞书没有返回表情标识。");
  }
}

// The SDK expects Axios with a response interceptor that unwraps the body.
export function sdkTransport(http: ReturnType<typeof transport>) {
  return http as unknown as NonNullable<ConstructorParameters<typeof Client>[0]["httpInstance"]>;
}

export class FeishuHttp {
  readonly client: Client;
  readonly cache = new Map<string | symbol, { value: unknown; expires: number }>();
  readonly signal: AbortSignal;
  readonly stallMs: number;
  private readonly diagnostics?: Diagnostics;
  revision = 0;

  constructor(config: FeishuConfig, signal: AbortSignal, timeout: number, retrySignal = signal,
    diagnostics?: Diagnostics, stallMs = DEFAULT_STALL_MS) {
    this.signal = signal;
    this.stallMs = stallMs;
    this.diagnostics = diagnostics;
    const reused = new WeakMap<ClientRequest, ReusedSocket>();
    const replays = new WeakMap<InternalAxiosRequestConfig, ApiError>();
    const http = transport(signal, timeout, reused);
    const nodeAdapter = axios.getAdapter("http");
    const replayed = (request: InternalAxiosRequestConfig | undefined) => !!request && replays.has(request);
    const markError = (error: ApiError, request: InternalAxiosRequestConfig | undefined, status?: number) => {
      const signal = request?.signal;
      if (!error.code && signal?.aborted && "reason" in signal && obj(signal.reason).name === "TimeoutError") {
        error.transportCode = "timeout";
      }
      error.afterReplay = replayed(request);
      return this.reportFailure(identifyOperation(request?.method, request?.url), error, status);
    };
    const alreadyDeleted = (request: InternalAxiosRequestConfig | undefined, body: unknown, status: number) =>
      request?.method === "delete" && replayed(request) && reactionAbsent(body, status);
    http.interceptors.request.use(request => {
      const method = request.method ?? "get";
      const path = URL.parse(request.url ?? "")?.pathname ?? "";
      if (replayable(method, path, request.data)) {
        request.adapter = async prepared => {
          let original: ApiError;
          try {
            return await nodeAdapter(prepared);
          } catch (error) {
            if (retrySignal.aborted || prepared.signal?.aborted || !reusedDisconnect(error, reused)) throw error;
            original = asApiError(error);
            original.transportCode ??= "ECONNRESET";
          }
          // The Node adapter encodes the original FormData/File anew on each
          // call. Each replay has its own agents, with no shared idle sockets.
          const retry = {
            ...prepared,
            headers: new AxiosHeaders(prepared.headers).set("Connection", "close"),
            httpAgent: new HttpAgent(),
            httpsAgent: new HttpsAgent(),
          };
          replays.set(retry, original);
          return nodeAdapter(retry);
        };
      }
      if (String(AxiosHeaders.from(request.headers).getContentType()) === "multipart/form-data") {
        const form = new FormData();
        for (const [key, value] of Object.entries(obj(request.data))) {
          if (value instanceof File) form.append(key, new MultipartFile([value], value.name, { type: value.type }));
          else form.append(key, String(value));
        }
        request.data = form;
      }
      return request;
    });
    http.interceptors.response.use(async response => {
      const body = response.data;
      const operation = identifyOperation(response.config.method, response.config.url);
      const recovered = replays.get(response.config);
      if (alreadyDeleted(response.config, body, response.status)) {
        if (recovered) this.reportFailure(operation, recovered);
        this.succeeded(operation);
        return { code: 0 } as never;
      }
      if (response.config.responseType === "stream") {
        if (String(response.headers["content-type"] ?? "").includes("application/json")) {
          // A resource may itself be JSON. Feishu's API errors use a JSON envelope.
          if (!/attachment|filename=/i.test(String(response.headers["content-disposition"] ?? ""))) {
            try {
              const resource = await inspectJsonResource(body as Readable, obj(response.headers));
              return { ...resource, status: response.status, recovered } satisfies DownloadResponse as never;
            } catch (error) {
              throw markError(asApiError(error), response.config, response.status);
            }
          }
        }
        return { stream: body, headers: response.headers, status: response.status, recovered } as never;
      }
      if (Number(obj(body).code)) {
        throw markError(responseError(body, response.status, obj(response.headers), operation), response.config);
      }
      const missing = missingResult(operation, body);
      if (missing) {
        const error = new ApiError(missing, 0, response.status);
        error.transportCode = "BAD_RESPONSE";
        throw markError(error, response.config);
      }
      if (recovered) this.reportFailure(operation, recovered);
      this.succeeded(operation);
      return body;
    }, async error => {
      if (axios.isAxiosError(error) && error.response &&
          alreadyDeleted(error.config, error.response.data, error.response.status)) {
        const recovered = error.config && replays.get(error.config);
        if (recovered) this.reportFailure("deleteReaction", recovered);
        this.succeeded("deleteReaction");
        return { code: 0 };
      }
      if (axios.isAxiosError(error) && error.response && error.config?.responseType === "stream") {
        const stream = error.response.data as Readable;
        const headers = obj(error.response.headers);
        const status = error.response.status;
        let body: unknown;
        try {
          body = await readErrorBody(stream);
        } catch (readError) {
          throw markError(asApiError(readError), error.config, status);
        } finally {
          stream.destroy();
        }
        throw markError(responseError(body, status, headers, "download"), error.config);
      }
      const request = axios.isAxiosError(error) ? error.config : undefined;
      throw markError(asApiError(error), request);
    });
    this.client = new Client({
      appId: config.appId,
      appSecret: config.appSecret,
      domain: sdkDomain(config),
      logger: silentLogger,
      httpInstance: sdkTransport(http),
      source: "pa-imgateway-feishu",
      cache: {
        set: async (key, value, expires = Infinity) => {
          this.cache.set(key.valueOf(), { value, expires });
          return true;
        },
        get: async key => {
          const entry = this.cache.get(key.valueOf());
          if (entry && entry.expires > Date.now()) return entry.value;
          return undefined;
        },
      },
    });
  }

  reportFailure(operation: Operation | undefined, error: unknown, status?: number): ApiError {
    const mapped = asApiError(error);
    if (!mapped.reported && operation) {
      mapped.reported = true;
      this.diagnostics?.failed(operation, { ...mapped, status: status ?? mapped.status });
    }
    return mapped;
  }

  succeeded(operation: Operation | undefined): void {
    this.diagnostics?.succeeded(operation);
  }

  async request<T>(method: string, url: string, options: {
    data?: Record<string, unknown>; params?: Record<string, string>; multipart?: boolean;
    download?: boolean; transfer?: MediaTransfer;
  } = {}): Promise<T> {
    this.signal.throwIfAborted();
    const revision = this.revision;
    const request = {
      method, url, data: options.data, params: options.params,
      ...(options.multipart && { headers: { "Content-Type": "multipart/form-data" } }),
      ...(options.download && { responseType: "stream" as const }),
      ...(options.transfer && { timeout: 0, signal: options.transfer.signal, transport: options.transfer.transport }),
    };
    const send = () => this.client.request<T>(request);
    try {
      return await send();
    } catch (error) {
      const mapped = asApiError(error);
      if (mapped.afterReplay || mapped.permission || !expired.has(mapped.code) && mapped.status !== 401) throw mapped;
      if (revision === this.revision) {
        this.cache.delete(CTenantAccessToken);
        this.revision++;
      }
      return send();
    }
  }
}

async function readErrorBody(stream: Readable): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > 16_384) return {};
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

async function inspectJsonResource(stream: Readable, headers: Headers) {
  const iterator = stream.iterator({ destroyOnReturn: false });
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of iterator) {
    chunks.push(chunk);
    length += chunk.length;
    if (length > 16_384) {
      const restored = Readable.from((async function* () {
        yield* chunks;
        yield* stream;
      })());
      restored.once("close", () => stream.destroy());
      return { stream: restored, headers };
    }
  }
  let preview: unknown;
  try {
    preview = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return { stream: Readable.from(chunks), headers };
  }
  const body = obj(preview);
  if (Number(body.code) && typeof body.msg === "string") throw responseError(body, 200, headers, "download");
  return { stream: Readable.from(chunks), headers };
}

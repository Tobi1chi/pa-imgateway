import { fail as invariantFailure } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { botAgent, channelVersion, type WeixinAccount, type WeixinConfig } from "./config.ts";

export interface MediaRef {
  full_url?: string;
  encrypt_query_param?: string;
  aes_key?: string;
}
export interface MediaFields {
  media?: MediaRef;
  aeskey?: string;
  file_name?: string;
  md5?: string;
  text?: string;
  sample_rate?: number;
}
export interface MessageItem {
  type?: number;
  msg_id?: string;
  text_item?: { text?: string };
  image_item?: MediaFields;
  voice_item?: MediaFields;
  file_item?: MediaFields;
  video_item?: MediaFields;
  ref_msg?: { svr_id?: string; title?: string; message_item?: MessageItem };
}
export interface WireMessage {
  message_id?: string;
  seq?: string;
  client_id?: string;
  create_time_ms?: number;
  delete_time_ms?: number;
  message_type?: number;
  from_user_id?: string;
  group_id?: string;
  item_list?: MessageItem[];
  context_token?: string;
}
export interface BotResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  rateLimited?: boolean;
  message_id?: string;
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
  msgs?: WireMessage[];
  typing_ticket?: string;
  upload_param?: string;
  upload_full_url?: string;
}

export class HttpError extends Error {
  status: number;
  retryAfter?: string;
  cdn = false;

  constructor(status: number, retryAfter?: string) {
    super(`微信接口返回 HTTP ${status}。`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export class BotError extends Error {
  ret: number;
  errmsg: string;
  rateLimited: boolean;
  messageId?: string;

  constructor(response: BotResponse) {
    const codes = [Number(response.ret || 0), Number(response.errcode || 0)];
    const ret = codes.includes(-14) ? -14 : codes[0] || codes[1];
    const errmsg = response.errmsg ?? "";
    super(`微信拒绝了：ret=${ret} errmsg=${errmsg}`);
    this.ret = ret;
    this.errmsg = errmsg;
    this.rateLimited = response.rateLimited === true;
    this.messageId = response.message_id;
  }
}

function redactErrmsg(value: string, secrets: (string | undefined)[]): string {
  const controls = /[\p{Cc}\p{Cf}]/gu;
  const clean = value.replace(controls, "");
  const ranges = [...clean.matchAll(/[A-Za-z0-9+/_-]{24,}={0,2}/g)].map(({ 0: match, index }) => [index, index + match.length]);
  for (const secret of new Set(secrets)) {
    const literal = secret?.replace(controls, "");
    if (!literal) continue;
    for (let index = clean.indexOf(literal); index >= 0; index = clean.indexOf(literal, index + 1)) {
      ranges.push([index, index + literal.length]);
    }
  }
  let result = "";
  let end = 0;
  for (const [start, stop] of ranges.sort((a, b) => a[0] - b[0])) {
    if (start >= end) result += clean.slice(end, start) + "***";
    end = Math.max(end, stop);
  }
  return [...(result + clean.slice(end))].slice(0, 120).join("");
}

export function checkBot(response: BotResponse): void {
  if (Number(response.ret || 0) || Number(response.errcode || 0)) throw new BotError(response);
}

export function isAuth(error: unknown): boolean {
  return error instanceof BotError && error.ret === -14 ||
    error instanceof HttpError && !error.cdn && (error.status === 401 || error.status === 403);
}

const connectErrors = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);

export function isConnectError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
  return error instanceof ConnectionError || connectErrors.has(code) || /^(?:ERR_TLS_|ERR_SSL_)/.test(code);
}

class ConnectionError extends Error {}

const identifiers = new Set(["message_id", "msg_id", "svr_id", "seq"]);

export function parseJson<T>(text: string): T {
  try {
    const result = JSON.parse(text, (key, value, context?: { source: string }) =>
      identifiers.has(key) && typeof value === "number" ? context?.source ?? String(value) : value);
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
    return result as T;
  } catch {
    throw new Error("微信接口返回了无效的 JSON。");
  }
}

export function request(url: string | URL, options: {
  signal: AbortSignal;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string | Buffer;
  agent?: false;
}): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      reject(new Error("微信接口地址无效。"));
      return;
    }
    const send = parsed.protocol === "https:" ? httpsRequest : httpRequest;
    let connected = false;
    const req = send(parsed, {
      method: options.method ?? "GET",
      signal: options.signal,
      agent: options.agent,
      headers: {
        ...options.headers,
        ...(options.body === undefined ? {} : { "Content-Length": Buffer.byteLength(options.body) }),
      },
    }, (response) => {
      connected = true;
      if ((response.statusCode ?? invariantFailure("Expected response.statusCode")) < 200 || (response.statusCode ?? invariantFailure("Expected response.statusCode")) >= 300) {
        response.destroy();
        reject(new HttpError((response.statusCode ?? invariantFailure("Expected response.statusCode")), response.headers["retry-after"]));
      } else {
        resolve(response);
      }
    });
    req.once("socket", (socket) => {
      if (req.reusedSocket) connected = true;
      else socket.once(parsed.protocol === "https:" ? "secureConnect" : "connect", () => { connected = true; });
    });
    req.on("error", (error) => reject(connected ? error : new ConnectionError("无法连接微信服务器。")));
    req.end(options.body);
  });
}

export async function requestJson<T>(url: string | URL, options: {
  signal: AbortSignal;
  timeout: number;
  headers: Record<string, string>;
  body?: unknown;
  agent?: false;
}): Promise<T> {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeout)]);
  const response = await request(url, {
    signal, headers: options.headers, agent: options.agent,
    method: options.body === undefined ? "GET" : "POST",
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const buffers: Buffer[] = [];
  for await (const chunk of response) buffers.push(chunk);
  return parseJson<T>(Buffer.concat(buffers).toString("utf8"));
}

export function appHeaders(config: WeixinConfig): Record<string, string> {
  const [, major, minor, patch] = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(config.protocolVersion) ?? [];
  return {
    "iLink-App-Id": config.appId,
    "iLink-App-ClientVersion": String(((Number(major) & 255) << 16) | ((Number(minor) & 255) << 8) | (Number(patch) & 255)),
  };
}

export function postHeaders(config: WeixinConfig, token?: string): Record<string, string> {
  return {
    ...appHeaders(config),
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": Buffer.from(String(randomBytes(4).readUInt32BE())).toString("base64"),
    ...(token ? { Authorization: "Bearer " + token } : {}),
  };
}

export function botUrl(base: string, endpoint: string): URL {
  return new URL(`ilink/bot/${endpoint}`, base.replace(/\/+$/, "") + "/");
}

interface BotBody {
  [key: string]: unknown;
  context_token?: string;
  typing_ticket?: string;
  to_user_id?: string;
  ilink_user_id?: string;
  msg?: { [key: string]: unknown; context_token?: string; to_user_id?: string };
}

export async function botRequest(account: WeixinAccount, config: WeixinConfig, endpoint: string, body: BotBody,
  signal: AbortSignal, timeout = config.requestTimeoutMs): Promise<BotResponse> {
  const response = await requestJson<BotResponse>(botUrl(account.baseUrl, endpoint), {
    headers: postHeaders(config, account.botToken), signal, timeout,
    // 避免复用刚断开的空闲连接，把未发出的消息误判为回执未知。
    agent: endpoint === "sendmessage" ? false : undefined,
    body: { ...body, base_info: { channel_version: channelVersion(config), bot_agent: botAgent(config.botAgent) } },
  });
  const raw = typeof response.errmsg === "string" ? response.errmsg : "";
  response.rateLimited = Number(response.ret) === -2 && /rate.?limit|too (many|frequent)|频(率|繁)|limited/i.test(raw);
  response.errmsg = raw ? redactErrmsg(raw, [account.botToken, account.ilinkUserId, account.ilinkBotId,
    body.context_token, body.typing_ticket, body.to_user_id, body.ilink_user_id,
    body.msg?.context_token, body.msg?.to_user_id]) : "";
  return response;
}

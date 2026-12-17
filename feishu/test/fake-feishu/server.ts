import { fail as invariantFailure } from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSecureServer, type ServerOptions } from "node:https";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import protobuf from "protobufjs";
import { WebSocketServer, WebSocket } from "ws";

// The field layout is the SDK's pbbp2 wire schema. Reimplemented as a schema
// here so the fake server exercises the SDK's actual framing and dispatcher.
const frame = protobuf.parse(`
  syntax = "proto2";
  package pbbp2;
  message Header { required string key = 1; required string value = 2; }
  message Frame {
    required uint64 SeqID = 1;
    required uint64 LogID = 2;
    required int32 service = 3;
    required int32 method = 4;
    repeated Header headers = 5;
    optional string payloadEncoding = 6;
    optional string payloadType = 7;
    optional bytes payload = 8;
    optional string LogIDNew = 9;
  }
`).root.lookupType("pbbp2.Frame");

interface Frame {
  SeqID: number;
  LogID: number;
  service: number;
  method: number;
  headers: Array<{ key: string; value: string }>;
  payload?: Uint8Array;
}

interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
  multipart: string;
  at: number;
  socketId: number;
  connection: string | undefined;
}

type Fault = {
  code?: number; status?: number; message?: string; headers?: Record<string, string>; error?: unknown;
  drop?: "before" | "after" | "responding" | "information"; pause?: number;
};
type Resource = {
  body: Buffer; mime: string; disposition?: string; chunked?: boolean; pause?: number;
  chunks?: { bytes: number; delayMs: number }; declaredBytes?: number;
};
type Message = { id: string; type: string; content: string; conversation: string; editCount: number };
type Ack = { code: number; data?: unknown };

const settings = { PingInterval: 1, ReconnectCount: 1, ReconnectInterval: 500, ReconnectNonce: 30 };
export const APP_ID = "cli_1234567890abcdef";
export const FAKE_SECRET = "fake-only";
export const BOT_ID = "ou_bot";

function json(response: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

const sent = (id: string) => ({ code: 0, data: { message_id: id } });

const sendScopes = ["im:message", "im:message:send_as_bot", "im:message:send"];
const reactionScopes = ["im:message", "im:message.reactions:write_only"];
const uploadScopes = ["im:resource", "im:resource:upload"];
const scopeRules: [string, RegExp, string[]][] = [
  ["GET", /^messages\/[^/]+\/resources\/[^/]+$/, ["im:message.history:readonly", "im:message:readonly", "im:message"]],
  ["POST", /^messages(?:\/[^/]+\/reply)?$/, sendScopes],
  ["PUT", /^messages\/[^/]+$/, ["im:message", "im:message:send_as_bot", "im:message:update"]],
  ["PATCH", /^messages\/[^/]+$/, ["im:message", "im:message:send_as_bot", "im:message:update"]],
  ["POST", /^messages\/[^/]+\/reactions$/, reactionScopes],
  ["DELETE", /^messages\/[^/]+\/reactions\/[^/]+$/, reactionScopes],
  ["POST", /^(?:images|files)$/, uploadScopes],
  ["PATCH", /^messages\/[^/]+\/urgent_app$/, ["im:message.urgent", "im:message.urgent:app_send"]],
];

export class FakeFeishu {
  readonly http: ReturnType<typeof createServer> | ReturnType<typeof createSecureServer>;
  readonly ws = new WebSocketServer({ noServer: true });
  readonly sockets = new Set<Socket>();
  readonly requests: Request[] = [];
  readonly messages = new Map<string, Message>();
  readonly published: Message[] = [];
  readonly edits: Message[] = [];
  readonly revoked = new Set<string>();
  readonly resources = new Map<string, Resource>();
  readonly trace = new Map<string, (ack: Ack) => void>();
  readonly uuids = new Map<string, { id: string; at: number }>();
  readonly reactions = new Set<string>();
  readonly urgentCalls: string[] = [];
  uploadThrottle?: { bytes: number; delayMs: number; beforeMs?: number };
  uploadStarts = 0;
  readonly permissions = new Set(scopeRules.flatMap(([, , scopes]) => scopes).concat(
    "im:message.p2p_msg:readonly", "im:message.p2p_msg", "im:message.group_at_msg:readonly", "im:message.group_at_msg",
  ));
  fault?: (request: Request) => Fault | undefined;
  discoveryCode = 0;
  appId = APP_ID;
  discoveryStatus = 200;
  discoveryPause = 0;
  upgradeStatus = 101;
  upgradeCode?: number;
  holdUpgrade = false;
  token = "fake-tenant";
  tokens = 0;
  pings = 0;
  endpoints = 0;
  upgradeAttempts = 0;
  now = Date.now;
  url = "";
  private next = 0;
  private traceId = 0;
  private readonly secure: boolean;
  private readonly socketIds = new WeakMap<Socket, number>();
  private readonly reactionIds = new Map<string, string>();
  private socketCount = 0;

  constructor(tls?: ServerOptions) {
    const listener = (req: IncomingMessage, res: ServerResponse) => void this.route(req, res).catch(() => res.destroy());
    this.secure = !!tls;
    this.http = tls ? createSecureServer(tls, listener) : createServer(listener);
    this.http.on("connection", socket => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.http.on("upgrade", (req, socket, head) => {
      this.upgradeAttempts++;
      if (this.holdUpgrade) {
        socket.once("end", () => socket.destroy());
        return;
      }
      if (this.upgradeStatus !== 101) {
        const authError = this.upgradeCode === undefined ? "" : `handshake-autherrcode: ${this.upgradeCode}\r\n`;
        socket.end(`HTTP/1.1 ${this.upgradeStatus} Forbidden\r\n${authError}Content-Length: 0\r\n\r\n`);
        return;
      }
      this.ws.handleUpgrade(req, socket, head, ws => this.accept(ws));
    });
  }

  async start(port = 0): Promise<void> {
    await new Promise<void>(resolve => this.http.listen(port, "127.0.0.1", resolve));
    const addr = this.http.address();
    if (!addr || typeof addr === "string") throw new Error("Fake Feishu has no TCP address");
    this.url = `${this.secure ? "https" : "http"}://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    this.disconnect();
    for (const socket of this.sockets) socket.destroy();
    await Promise.all([
      new Promise<void>(resolve => this.http.close(() => resolve())),
      new Promise<void>(resolve => this.ws.close(() => resolve())),
    ]);
  }

  disconnect(): void {
    for (const ws of this.ws.clients) ws.terminate();
  }

  private accept(ws: WebSocket): void {
    ws.on("message", bytes => {
      const packet = frame.decode(bytes as Buffer) as unknown as Frame;
      const headers = Object.fromEntries(packet.headers.map(header => [header.key, header.value]));
      if (headers.type === "ping") {
        this.pings++;
        ws.send(frame.encode({
          SeqID: 0, LogID: 0, service: packet.service, method: 0,
          headers: [{ key: "type", value: "pong" }], payload: Buffer.from(JSON.stringify(settings)),
        }).finish());
      } else {
        const ack = JSON.parse(Buffer.from(packet.payload ?? []).toString()) as { code: number; data?: string };
        this.trace.get(headers.trace_id)?.({
          code: ack.code,
          data: ack.data ? JSON.parse(Buffer.from(ack.data, "base64").toString()) : undefined,
        });
      }
    });
  }

  async push(event: unknown, fragments = 1, type = "event"): Promise<Ack> {
    const socket = [...this.ws.clients].find(ws => ws.readyState === WebSocket.OPEN);
    if (!socket) throw new Error("Fake Feishu has no connected SDK client");
    const seq = ++this.traceId;
    const id = `wire-${seq}`;
    const bytes = Buffer.from(JSON.stringify(event));
    const step = Math.ceil(bytes.length / fragments);
    const ack = Promise.withResolvers<Ack>();
    const timeout = setTimeout(() => ack.reject(new Error(`ACK timeout for ${id}`)), 2_000);
    this.trace.set(id, ack.resolve);
    try {
      for (let i = 0; i < fragments; i++) {
        socket.send(frame.encode({
          SeqID: seq, LogID: seq, service: 1, method: 1,
          headers: Object.entries({ type, message_id: id, trace_id: id, sum: String(fragments), seq: String(i) })
            .map(([key, value]) => ({ key, value })),
          payload: bytes.subarray(i * step, (i + 1) * step),
        }).finish());
      }
      return await ack.promise;
    } finally {
      clearTimeout(timeout);
      this.trace.delete(id);
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const upload = /^\/open-apis\/im\/v1\/(images|files)$/.test(url.pathname);
    const throttle = upload ? this.uploadThrottle : undefined;
    if (upload) this.uploadStarts++;
    if (throttle?.beforeMs) await delay(throttle.beforeMs);
    const chunks: Buffer[] = [];
    let sincePause = 0;
    for await (const data of req) {
      chunks.push(data);
      sincePause += data.length;
      if (throttle && sincePause >= throttle.bytes) {
        sincePause = 0;
        await delay(throttle.delayMs);
      }
    }
    const bytes = Buffer.concat(chunks).toString();
    const multipart = req.headers["content-type"]?.includes("multipart/") ? bytes : "";
    const body = multipart || !bytes ? {} : JSON.parse(bytes) as Record<string, unknown>;
    const method = req.method ?? "GET";
    if (url.pathname === "/callback/ws/endpoint") {
      this.endpoints++;
      if (this.discoveryPause) await delay(this.discoveryPause);
      if (this.discoveryCode || body.AppID !== this.appId || body.AppSecret !== FAKE_SECRET) {
        json(res, { code: this.discoveryCode || 514, msg: "fake denied" }, this.discoveryStatus);
      } else {
        json(res, { code: 0, data: { URL: `${this.url.replace(/^http/, "ws")}/socket?device_id=test&service_id=1`, ClientConfig: settings } });
      }
      return;
    }
    const tokenRequest = url.pathname === "/open-apis/auth/v3/tenant_access_token/internal";
    if (!tokenRequest && req.headers.authorization !== `Bearer ${this.token}`) {
      json(res, { code: 99991663, msg: "expired fake credentials" }, 401);
      return;
    }
    const socketId = this.socketIds.get(req.socket) ?? ++this.socketCount;
    this.socketIds.set(req.socket, socketId);
    const request = {
      method, path: url.pathname, query: url.searchParams, body: tokenRequest ? {} : body,
      multipart, at: performance.now(), socketId, connection: req.headers.connection,
    };
    this.requests.push(request);
    const fault = this.fault?.(request);
    if (fault?.pause) await delay(fault.pause);
    if (fault?.drop === "before") { req.socket.destroy(); return; }
    if (fault?.drop === "responding" || fault?.drop === "information") {
      if (fault.drop === "information") res.writeEarlyHints({ link: "</asset>; rel=preload" });
      else res.writeHead(200, { "Content-Type": "application/json" }).write('{"code":');
      await delay(20);
      req.socket.destroy();
      return;
    }
    if (fault?.code || fault?.status) {
      json(res, { code: fault.code ?? 0, msg: fault.message ?? "fake fault", error: fault.error }, fault.status ?? 200, fault.headers);
      return;
    }
    const imPath = request.path.replace(/^\/open-apis\/im\/v1\//, "");
    const rule = scopeRules.find(([verb, path]) => verb === method && path.test(imPath));
    if (rule && !rule[2].some(scope => this.permissions.has(scope))) {
      const scopes = rule[2];
      json(res, {
        code: 99991672,
        msg: `Access denied. One of the following scopes is required: [${scopes.join(", ")}]. Apply at https://open.feishu.cn/app/${this.appId}/auth`,
        error: {
          log_id: "fake_permission_log",
          permission_violations: scopes.map(subject => ({ type: "action_scope_required", subject })),
        },
      }, 400);
      return;
    }
    const finish = (response: unknown) => {
      if (fault?.drop === "after") req.socket.destroy();
      else json(res, response);
    };

    const path = request.path;
    if (tokenRequest) {
      this.tokens++;
      if (body.app_id !== this.appId || body.app_secret !== FAKE_SECRET) {
        json(res, { code: 10003, msg: "fake invalid credentials" });
      } else {
        finish({ code: 0, tenant_access_token: this.token, expire: 7_200 });
      }
      return;
    }
    if (path === "/open-apis/bot/v3/info") {
      finish({ code: 0, bot: { open_id: BOT_ID } });
      return;
    }
    const root = "/open-apis/im/v1";
    if (path === root + "/images" || path === root + "/files") {
      finish({ code: 0, data: path.endsWith("images") ? { image_key: `img_${++this.next}` } : { file_key: `file_${++this.next}` } });
      return;
    }
    const match = /^\/open-apis\/im\/v1\/messages\/([^/]+)(?:\/(.*))?$/.exec(path);
    const target = match?.[1] ?? "";
    const sub = match?.[2];
    if (method === "POST" && (path === root + "/messages" || sub === "reply")) {
      if (sub && this.revoked.has(target)) {
        json(res, { code: 230011, msg: "target has been withdrawn" }, 400);
        return;
      }
      const uuid = String(body.uuid);
      const prior = this.uuids.get(uuid);
      const now = this.now();
      const id = prior && now - prior.at < 3_600_000 ? prior.id : `om_${++this.next}`;
      if (!this.messages.has(id)) {
        const message = {
          id, type: String(body.msg_type), content: String(body.content),
          conversation: String(body.receive_id ?? "oc_test"), editCount: 0,
        };
        this.messages.set(id, message);
        this.published.push({ ...message });
        this.uuids.set(uuid, { id, at: now });
      }
      finish(sent(id));
      return;
    }
    if (sub?.startsWith("resources/")) {
      if (fault?.drop === "after") { req.socket.destroy(); return; }
      const resource = this.resources.get(decodeURIComponent(sub.slice("resources/".length)));
      if (!resource) {
        json(res, { code: 234001, msg: "fake missing resource" }, 404);
        return;
      }
      res.writeHead(200, {
        "Content-Type": resource.mime,
        ...(!resource.chunked && { "Content-Length": resource.declaredBytes ?? resource.body.length }),
        ...(resource.disposition && { "Content-Disposition": resource.disposition }),
      });
      if (resource.chunks) {
        for (let offset = 0; offset < resource.body.length && !res.destroyed; offset += resource.chunks.bytes) {
          res.write(resource.body.subarray(offset, offset + resource.chunks.bytes));
          await delay(resource.chunks.delayMs);
        }
        if (!res.destroyed) res.end();
      } else if (resource.pause) {
        res.write(resource.body.subarray(0, 1));
        await delay(resource.pause);
        res.end(resource.body.subarray(1));
      } else {
        res.end(resource.body);
      }
      return;
    }
    if (sub === "reactions" && method === "POST") {
      const key = `${target}:${JSON.stringify(body.reaction_type)}`;
      const current = this.reactionIds.get(key);
      const id = current && this.reactions.has(current) ? current : `reaction_${++this.next}`;
      this.reactionIds.set(key, id);
      this.reactions.add(id);
      finish({ code: 0, data: { reaction_id: id } });
      return;
    }
    if (sub?.startsWith("reactions/") && method === "DELETE") {
      if (this.reactions.delete(sub.slice("reactions/".length))) finish({ code: 0 });
      else json(res, { code: 231011, msg: "reaction not found" }, 400);
      return;
    }
    if (sub === "urgent_app" && method === "PATCH") {
      this.urgentCalls.push(target);
      finish({ code: 0 });
      return;
    }
    if (!sub && (method === "PUT" || method === "PATCH") && this.messages.has(target)) {
      const m = this.messages.get(target) ?? invariantFailure("Expected this.messages.get");
      if (method === "PUT" && m.editCount >= 20) {
        json(res, { code: 230099, msg: "fake edit limit" }, 400);
        return;
      }
      m.editCount++;
      m.content = String(body.content);
      this.edits.push({ ...m });
      finish(sent(target));
      return;
    }
    json(res, { code: 230011, msg: "fake message not found" }, 404);
  }
}

export function envelope(type: string, data: object, id: string): object {
  return { schema: "2.0", header: { event_id: id, event_type: type, create_time: "1780000000000" }, event: data };
}

export function message(id: string, opts: {
  chat?: string; chatType?: string; sender?: string; senderName?: string; senderType?: string; content?: object;
  type?: string; mentions?: object[]; parent?: string; root?: string; thread?: string; eventId?: string;
} = {}): object {
  return envelope("im.message.receive_v1", {
    sender: { sender_type: opts.senderType ?? "user", sender_id: { open_id: opts.sender ?? "ou_owner" }, name: opts.senderName },
    message: {
      message_id: id, chat_id: opts.chat ?? "oc_test", chat_type: opts.chatType ?? "p2p", create_time: "1780000000123",
      message_type: opts.type ?? "text", content: JSON.stringify(opts.content ?? { text: "hello" }), mentions: opts.mentions,
      parent_id: opts.parent, root_id: opts.root, thread_id: opts.thread,
    },
  }, opts.eventId ?? `event_${id}`);
}

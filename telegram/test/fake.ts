import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, createServer as createTcpServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Message, Update } from "@grammyjs/types";
import { createTelegramAdapter, type ChannelAdapter, type ChannelSink, type InboundAction,
  type InboundMessage, type OutboundMessage, type TelegramConfig } from "../src/core/index.ts";

export const bot = { id: 321, is_bot: true, first_name: "Fake", username: "pa_fake_bot",
  can_join_groups: true, can_read_all_group_messages: false };
export const fakeToken = () => `${bot.id}:fake_${Math.random().toString(36).slice(2)}`;
export const user = { id: 72, is_bot: false, first_name: "小明" };
export const group = { id: -900, type: "supergroup" as const, title: "测试群" };
export const dm = { id: 72, type: "private" as const, first_name: "小明" };

export function update(updateId: number, fields: Partial<Message> = {}): Update {
  return {
    update_id: updateId,
    message: {
      message_id: updateId, date: 1_700_000_000, chat: dm, from: user, text: "你好", ...fields,
    } as Update["message"],
  };
}

export function callback(updateId: number, data: string, message = update(3).message): Update {
  return {
    update_id: updateId,
    callback_query: { id: `callback-${updateId}`, from: user, data, message, chat_instance: "fake" },
  };
}

export function outgoing(key: string, text: string, other: Partial<OutboundMessage> = {}): OutboundMessage {
  return { key, text, conversation: String(dm.id), ...other };
}

export function ok(response: ServerResponse, result: unknown) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ ok: true, result }));
}

export function reject(response: ServerResponse, errorCode: number, description: string, retryAfter?: number) {
  response.writeHead(errorCode, { "content-type": "application/json" });
  response.end(JSON.stringify({ ok: false, error_code: errorCode, description,
    ...(retryAfter === undefined ? {} : { parameters: { retry_after: retryAfter } }),
  }));
}

export interface Call {
  method: string;
  // The fake server records arbitrary test payloads and returns only synthetic responses.
  body: Record<string, unknown> & {
    chat_id: number; caption_entities: { type: string }[]; file_id: string; filePath: string; text: string; caption: string; offset: number; timeout: number; limit: number
    reply_parameters: { message_id: number }
    reply_markup: { inline_keyboard: { text: string; callback_data: string; style?: string }[][] }
    rich_message: { blocks: { type: string; text: string }[]; markdown: string }
  };
  multipart?: string;
  at: number;
  socketId: number;
  messageId?: number;
}

type Hook = (call: Call, res: ServerResponse) => void | Promise<void>;

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

function socketsOn(server: Server) {
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    socket.on("error", () => {});
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  };
  server.on("connection", track);
  let closing: Promise<void> | undefined;
  return { track, sockets, close: () => closing ??= new Promise<void>(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }) };
}

function parseMultipart(multipart: string, type: string): Call["body"] {
  const boundary = type.split("boundary=")[1];
  const body = {} as Call["body"];
  for (const part of multipart.split(`--${boundary}`)) {
    const split = part.indexOf("\r\n\r\n");
    if (split < 0) continue;
    const header = part.slice(0, split);
    if (header.includes(";filename=")) continue;
    const key = /name="([^"]+)"/.exec(header)?.[1];
    if (!key) continue;
    const raw = part.slice(split + 4, -2);
    try { body[key] = JSON.parse(raw); } catch { body[key] = raw; }
  }
  return body;
}

export function untilClosed(res: ServerResponse): Promise<void> {
  return res.destroyed ? Promise.resolve() : once(res, "close").then(() => {});
}

export class FakeBot {
  calls: Call[] = [];
  hooks = new Map<string, Hook>();
  files = new Map<string, string>();
  updates: Update[] = [];
  identity = { ...bot };
  webhook = "";
  multipartReadDelayMs = 0;
  messageId = 100;
  readonly failures: unknown[] = [];
  private readonly waits = new Set<() => void>();
  private readonly server = createServer((req, res) => {
    void this.handle(req, res).catch(error => {
      if (!req.aborted) this.failures.push(error);
      res.destroy();
    });
  });
  private readonly sockets = socketsOn(this.server);
  port = 0;

  async start() {
    this.port = await listen(this.server);
  }

  close() {
    return this.sockets.close();
  }

  get root() {
    return `http://127.0.0.1:${this.port}`;
  }

  get openSockets() {
    return this.sockets.sockets.size;
  }

  get waitingPolls() {
    return this.waits.size;
  }

  dropConnections() {
    for (const socket of this.sockets.sockets) socket.destroy();
  }

  add(...updates: Update[]) {
    this.updates.push(...updates);
    for (const awaken of this.waits) awaken();
  }

  log(method: string) {
    return this.calls.filter(call => call.method === method);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const path = req.url ?? "";
    const filePath = /^\/file\/bot[^/]+\/(.*)$/.exec(path)?.[1];
    const method = filePath ? "download" : (path.split("/").at(-1) ?? assert.fail("Expected path.split"));
    const type = req.headers["content-type"] ?? "";
    const multipartRequest = type.startsWith("multipart/");
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
      if (multipartRequest && this.multipartReadDelayMs) await sleep(this.multipartReadDelayMs);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const multipart = multipartRequest ? raw : undefined;
    const body = filePath ? { filePath: decodeURIComponent(filePath) }
      : multipart ? parseMultipart(multipart, type) : raw ? JSON.parse(raw) : {};
    const call = { method, body, multipart, at: Date.now(), socketId: (req.socket.remotePort ?? assert.fail("Expected req.socket.remotePort")) };
    this.calls.push(call);
    const hook = this.hooks.get(method);
    if (hook) await hook(call, res);
    else await this.respond(call, res);
  }

  async respond(call: Call, res: ServerResponse) {
    switch (call.method) {
      case "getMe": ok(res, this.identity); break;
      case "getWebhookInfo": ok(res, { url: this.webhook, pending_update_count: this.updates.length }); break;
      case "deleteWebhook": this.webhook = ""; ok(res, true); break;
      case "getUpdates": {
        const { offset, timeout, limit } = call.body;
        if (offset !== undefined) this.updates = this.updates.filter(update => update.update_id >= offset);
        if (!this.updates.length && timeout > 0) {
          await new Promise<void>(resolve => {
            const done = () => {
              clearTimeout(timer);
              this.waits.delete(done);
              res.off("close", done);
              resolve();
            };
            const timer = setTimeout(done, timeout * 1000);
            res.once("close", done);
            this.waits.add(done);
          });
        }
        if (!res.destroyed) ok(res, this.updates.slice(0, limit));
        break;
      }
      case "getFile": {
        const fileId = call.body.file_id;
        const data = this.files.get(fileId);
        if (data !== undefined) ok(res, { file_id: fileId, file_path: `files/${fileId}`, file_size: Buffer.byteLength(data) });
        else reject(res, 400, "Bad Request: wrong file identifier");
        break;
      }
      case "download": {
        const data = this.files.get(call.body.filePath.slice("files/".length));
        res.writeHead(data === undefined ? 404 : 200);
        res.end(data);
        break;
      }
      case "sendMessage":
      case "sendRichMessage":
      case "sendPhoto":
      case "sendVoice":
      case "sendDocument":
        call.messageId = ++this.messageId;
        ok(res, { message_id: call.messageId });
        break;
      case "editMessageText":
      case "editMessageCaption":
      case "editMessageReplyMarkup":
      case "answerCallbackQuery":
      case "sendChatAction":
      case "deleteMessage": ok(res, true); break;
      default: reject(res, 404, "Not Found");
    }
  }
}

export function sink() {
  const messages: InboundMessage[] = [];
  const actions: InboundAction[] = [];
  const states: Array<Parameters<ChannelSink["state"]>[0]> = [];
  const consumer: ChannelSink = {
    message: async message => { messages.push(message); },
    action: async action => { actions.push(action); },
    state: state => { states.push(state); },
  };
  return { messages, actions, states, consumer };
}

export async function eventually<T>(read: () => T | undefined | false, message = "等待条件成立", ms = 3_000): Promise<T> {
  const expires = Date.now() + ms;
  do {
    const value = read();
    if (value) return value;
    await sleep(5);
  } while (Date.now() < expires);
  assert.fail(message);
}

export async function fixture(t: TestContext, dataDir = tmpdir()) {
  const temporary = await mkdtempDisposable(join(dataDir, "telegram-test-"));
  const api = new FakeBot();
  const adapters = new Set<ChannelAdapter>();
  let closing: Promise<void> | undefined;
  const stop = () => closing ??= (async () => {
    await Promise.all([...adapters].map(adapter => adapter.stop()));
    await api.close();
    await temporary.remove();
    assert.deepEqual(api.failures, []);
  })();
  t.after(stop);
  await api.start();
  const stateDir = join(temporary.path, "state");
  const config = {
    token: fakeToken(), apiRoot: api.root, proxy: "direct", requestTimeoutMs: 350, pollTimeoutSeconds: 1,
    retryBaseMs: 10, retryMaxMs: 35, mediaGroupDelayMs: 35, editIntervalMs: 0,
  } satisfies TelegramConfig;

  function adapter(
    overrides: Partial<TelegramConfig> = {}, env: Record<string, string | undefined> = {}, directory = stateDir,
  ) {
    const channel = createTelegramAdapter({ config: { ...config, ...overrides }, stateDir: directory, env });
    adapters.add(channel);
    return channel;
  }

  return { api, adapter, stateDir, config, directory: temporary.path, stop };
}

function pipeTo(apiPort: number, socket: Socket, opened: (upstream: Socket) => void, track: (socket: Socket) => void) {
  const upstream = createConnection({ host: "127.0.0.1", port: apiPort });
  track(upstream);
  upstream.on("error", () => socket.destroy());
  socket.on("close", () => upstream.destroy());
  upstream.on("close", () => socket.destroy());
  upstream.once("connect", () => {
    opened(upstream);
    socket.pipe(upstream).pipe(socket);
  });
}

export async function fakeConnect(t: TestContext, apiPort: number) {
  const server = createServer();
  const sockets = socketsOn(server);
  const records: Array<{ target: string; authenticated: boolean }> = [];
  const controls = { refuse: 0, hang: false, closed: 0 };
  server.on("connect", (req, stream, head) => {
    const socket = stream as Socket;
    records.push({ target: (req.url ?? assert.fail("Expected req.url")), authenticated: Boolean(req.headers["proxy-authorization"]) });
    socket.once("close", () => controls.closed++);
    if (controls.hang) {
      socket.once("end", () => socket.destroy());
      socket.resume();
      return;
    }
    if (controls.refuse > 0) {
      controls.refuse--;
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    pipeTo(apiPort, socket, upstream => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
    }, sockets.track);
  });
  t.after(sockets.close);
  return { port: await listen(server), records, controls, close: sockets.close };
}

export async function fakeSocks(t: TestContext, apiPort: number) {
  const records: Array<{ target: string; port: number; domain: boolean }> = [];
  const controls = { refusals: 0, connections: 0, closed: 0, hang: false, authenticated: 0 };
  const server = createTcpServer(socket => {
    controls.connections++;
    socket.once("close", () => controls.closed++);
    let stage: "greet" | "auth" | "request" = "greet";
    let buffered = Buffer.alloc(0);
    const receive = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (controls.hang) return;
      if (stage === "greet" && buffered.length >= 2 + buffered[1]) {
        assert.equal(buffered[0], 5);
        const auth = buffered.subarray(2, 2 + buffered[1]).includes(2);
        buffered = buffered.subarray(2 + buffered[1]);
        stage = auth ? "auth" : "request";
        socket.write(Buffer.from([5, auth ? 2 : 0]));
      } else if (stage === "auth" && buffered.length > 2 + buffered[1]) {
        const userLength = buffered[1];
        const end = 3 + userLength + buffered[2 + userLength];
        if (buffered.length < end) return;
        controls.authenticated++;
        buffered = buffered.subarray(end);
        stage = "request";
        socket.write(Buffer.from([1, 0]));
      } else if (stage === "request" && buffered.length >= 5) {
        const domain = buffered[3] === 3;
        const end = domain ? 5 + buffered[4] : 8;
        if (buffered.length < end + 2) return;
        const target = domain ? buffered.toString("utf8", 5, end) : [...buffered.subarray(4, end)].join(".");
        records.push({ target, port: buffered.readUInt16BE(end), domain });
        socket.off("data", receive);
        const reply = [5, 0, 0, 1, 127, 0, 0, 1, 0, 0];
        if (controls.refusals > 0) {
          controls.refusals--;
          reply[1] = 5;
          socket.end(Buffer.from(reply));
          return;
        }
        pipeTo(apiPort, socket, upstream => {
          socket.write(Buffer.from(reply));
          if (buffered.length > end + 2) upstream.write(buffered.subarray(end + 2));
        }, sockets.track);
      }
    };
    socket.on("data", receive);
  });
  const sockets = socketsOn(server);
  t.after(sockets.close);
  return { port: await listen(server), records, controls };
}

export async function fakeTcp(t: TestContext, connected: (socket: Socket) => void) {
  const server = createTcpServer(connected);
  t.after(socketsOn(server).close);
  return listen(server);
}

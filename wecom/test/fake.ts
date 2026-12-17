import assert from "node:assert/strict";
import { createCipheriv, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage as Request, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { createWeComAdapter, type ChannelSink, type InboundAction, type InboundMessage,
  type WeComAdapterOptions } from "../src/index.ts";

interface Frame {
  cmd: string;
  headers: { req_id: string };
  body: Record<string, unknown> & {
    base64_data: string; userids: string[]; bot_id?: string; stream: { id: string; content: string; finish: boolean }
    markdown: { content: string }; text: { content: string }
    template_card: { main_title: { title: string }; sub_title_text: string; task_id: string; button_list: { key: string; text: string; style: number }[] }
  };
}

interface Behavior { code?: number; message?: string; body?: object; delay?: number; drop?: boolean; close?: boolean }

export function scratch(label: string) {
  mkdirSync(resolve(".tmp"), { recursive: true, mode: 0o700 });
  return mkdtempSync(resolve(".tmp", label + "-"));
}

export async function until<T>(get: () => T, label = "expected event", timeout = 3_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  do {
    const value = get();
    if (value) return value;
    await delay(5);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

export function encrypted(bytes: Buffer) {
  const key = Buffer.alloc(32, 9);
  const pad = 32 - bytes.length % 32;
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return { key: key.toString("base64"),
    data: Buffer.concat([cipher.update(Buffer.concat([bytes, Buffer.alloc(pad, pad)])), cipher.final()]) };
}

export async function fakeServer(t: TestContext) {
  const frames: Frame[] = [];
  const sockets: WebSocket[] = [];
  let closed = 0;
  let httpHandler = (_: Request, response: ServerResponse) => { response.writeHead(404).end(); };
  let handler: (frame: Frame, socket: WebSocket) => Behavior | undefined = () => undefined;
  const server = createServer((req, res) => httpHandler(req, res));
  const ws = new WebSocketServer({ server });
  const timers = new Set<ReturnType<typeof setTimeout>>();
  ws.on("connection", socket => {
    sockets.push(socket);
    socket.on("close", () => { closed++; });
    socket.on("message", bytes => {
      const frame = JSON.parse(bytes.toString()) as Frame;
      frames.push(frame.cmd === "aibot_subscribe" ? { ...frame, body: { bot_id: frame.body.bot_id } as Frame["body"] } : frame);
      const behavior = handler(frame, socket) ?? {};
      if (behavior.close) {
        socket.terminate();
        return;
      }
      if (behavior.drop) return;
      const body = behavior.body ?? ({
        aibot_upload_media_init: { upload_id: "upload-123" },
        aibot_upload_media_finish: { media_id: "media-123" },
      } as Record<string, object>)[frame.cmd];
      const acknowledge = () => {
        if (socket.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify({ headers: frame.headers, errcode: behavior.code ?? 0,
          errmsg: behavior.message ?? "test acknowledgement", body }));
      };
      if (behavior.delay) {
        const timer = setTimeout(() => { timers.delete(timer); acknowledge(); }, behavior.delay);
        timers.add(timer);
      } else acknowledge();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  function push(cmd: string, body: object, reqId: string = randomUUID()) {
    const socket = sockets.findLast(socket => socket.readyState === WebSocket.OPEN);
    assert.ok(socket);
    socket.send(JSON.stringify({ cmd, headers: { req_id: reqId }, body }));
    return reqId;
  }

  return {
    wsUrl: `ws://127.0.0.1:${port}`,
    httpUrl: `http://127.0.0.1:${port}`,
    frames, sockets,
    get closed() { return closed; },
    requests(cmd: string) { return frames.filter(frame => frame.cmd === cmd); },
    configure(fn: typeof handler) { handler = fn; },
    serve(fn: typeof httpHandler) { httpHandler = fn; },
    message(msgid: string, text = msgid, details: object = {}, reqId?: string) {
      return push("aibot_msg_callback", { msgid, chattype: "single", from: { userid: "reader" },
        msgtype: "text", text: { content: text }, ...details }, reqId);
    },
    event(eventtype: string, data: object = {}, details: object = {}, reqId?: string) {
      return push("aibot_event_callback", { msgid: randomUUID(), chattype: "single", from: { userid: "reader" },
        msgtype: "event", event: { eventtype, ...data }, ...details }, reqId);
    },
  };
}

export async function rig(t: TestContext, options: Partial<WeComAdapterOptions> = {}, connect = true,
    overrides: Partial<ChannelSink> = {}) {
  const fake = await fakeServer(t);
  const dataDir = options.dataDir ?? scratch("wecom");
  const states: Parameters<ChannelSink["state"]>[0][] = [];
  const messages: InboundMessage[] = [];
  const actions: InboundAction[] = [];
  const optionsUsed: WeComAdapterOptions = {
    botId: "fixture", secret: "fake-fixture-value", wsUrl: fake.wsUrl, dataDir, ...options,
    timings: { heartbeatMs: 50, reconnectBaseMs: 20, ackTimeoutMs: 100, partialIntervalMs: 45,
      streamDeadlineMs: 2_000, cardAutoUpdateMs: 70, authRetryMs: 150, downloadTimeoutMs: 300,
      sinkRetryBaseMs: 10, sinkRetryMaxMs: 30, rateWaitMaxMs: 0, ...options.timings },
  };
  const adapter = createWeComAdapter(optionsUsed);
  t.after(() => adapter.stop());
  const sink: ChannelSink = {
    async message(m) { messages.push(m); await overrides.message?.(m); },
    async action(a) { actions.push(a); await overrides.action?.(a); },
    state(s) { states.push(s); overrides.state?.(s); },
  };
  const start = async (wait = true) => {
    const from = states.length;
    await adapter.start(sink);
    if (wait) await until(() => states.slice(from).some(state => state.status === "connected"), "authentication");
  };
  if (connect) await start();
  return { fake, adapter, start, options: optionsUsed, messages, actions, states, dataDir, sink };
}

export const direct = "single:reader";
export const group = { chattype: "group", chatid: "room", from: { userid: "reader" } };
export const send = "aibot_send_msg";
export const reply = "aibot_respond_msg";
export const update = "aibot_respond_update_msg";
export const subscribe = "aibot_subscribe";

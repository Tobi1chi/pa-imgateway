import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  createAppAdapter, createPairCode, Store,
  type AppAdapter, type AppConfig, type Binder, type ChannelSink, type ChannelState,
  type InboundAction, type InboundMessage, type WebRoute, type WebServerLike, type WebUpgradeRoute,
} from "../src/core/index.ts";

export async function eventually(check: () => boolean | Promise<boolean>, message = "条件没有按时成立", timeout = 2_000) {
  const end = Date.now() + timeout;
  while (!await check()) {
    assert(Date.now() < end, message);
    await sleep(5);
  }
}

/** In-process stand-in for @deepseek-ai/dsh-host-webserver: exact, longest-prefix and exact-path upgrade routes. */
export async function fakeWebServer() {
  const exact = new Map<string, WebRoute>();
  const prefixes = new Map<string, WebRoute>();
  const upgrades = new Map<string, WebUpgradeRoute>();
  const upgraded = new Set<Duplex>();
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fake").pathname;
    let route = exact.get(path);
    if (!route) {
      const prefix = [...prefixes.keys()].filter(p => path === p || path.startsWith(`${p}/`)).sort((a, b) => b.length - a.length)[0];
      route = prefix ? prefixes.get(prefix) : undefined;
    }
    if (!route) { res.statusCode = 404; res.end(); return; }
    void route.handler(req, res);
  });
  server.on("upgrade", (req, socket: Duplex, head) => {
    const route = upgrades.get(new URL(req.url ?? "/", "http://fake").pathname);
    if (!route) { socket.destroy(); return; }
    upgraded.add(socket);
    socket.on("close", () => upgraded.delete(socket));
    void route.handler(req, socket, head);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const webServer: WebServerLike = {
    register(route) {
      const table = route.kind === "exact" ? exact : prefixes;
      if (table.has(route.path)) throw new Error(`重复的路由 ${route.path}`);
      table.set(route.path, route);
      return () => { if (table.get(route.path) === route) table.delete(route.path); };
    },
    registerUpgrade(route) {
      if (upgrades.has(route.path)) throw new Error(`重复的升级路由 ${route.path}`);
      upgrades.set(route.path, route);
      return () => { if (upgrades.get(route.path) === route) upgrades.delete(route.path); };
    },
  };
  return {
    webServer, base, ws: `ws://127.0.0.1:${address.port}/pa-app/ws`,
    routes: () => exact.size + prefixes.size + upgrades.size,
    openSockets: () => upgraded.size,
    async close() {
      for (const socket of upgraded) socket.destroy();
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}
export type FakeWebServer = Awaited<ReturnType<typeof fakeWebServer>>;

export function recordingSink() {
  const messages: InboundMessage[] = [];
  const actions: InboundAction[] = [];
  const states: ChannelState[] = [];
  let reject = false;
  const sink: ChannelSink = {
    async message(m) { if (reject) throw new Error("模拟网关拒收"); messages.push(m); },
    async action(a) { if (reject) throw new Error("模拟网关拒收"); actions.push(a); },
    state(s) { states.push(s); },
  };
  return { sink, messages, actions, states, reject(value: boolean) { reject = value; }, status: () => states.at(-1)?.status };
}

// A frame from the host, loosely typed for assertions.
export type Frame = Record<string, unknown> & { t: string; clientId?: string; key?: string; seq?: number; text?: string; at?: string; agent?: { name: string; avatarUrl: string }; attachments?: object[] };

/** A phone as the protocol describes it: pairs over HTTP, then speaks JSON frames over a real WebSocket. */
export class FakePhone {
  readonly id: string;
  readonly base: string;
  readonly wsUrl: string;
  token?: string;
  ws?: WebSocket;
  lastSeq = 0;
  autoAck = true;
  answerPings = true;
  /** Keep reconnecting after the socket drops, like the app's backoff loop. */
  stayOnline = false;
  readonly frames: Frame[] = [];
  readonly durable = new Map<string, Frame>();
  readonly accepted = new Set<string>();
  readonly pending = new Map<string, Frame>();
  closeCode?: number;
  welcome?: Frame;
  private retry?: NodeJS.Timeout;

  constructor(server: Pick<FakeWebServer, "base" | "ws">, id = "phone-1") {
    this.id = id;
    this.base = server.base;
    this.wsUrl = server.ws;
  }

  get connected() { return this.ws?.readyState === WebSocket.OPEN && !!this.welcome; }

  async pair(code: string, name = "测试手机") {
    const response = await fetch(`${this.base}/pa-app/pair`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device: { id: this.id, name, platform: "android" } }),
    });
    const body = await response.json() as { token?: string };
    if (response.ok) this.token = body.token;
    return { status: response.status, body };
  }

  /** Resolves with the welcome frame, or rejects with the close code. */
  connect(hello: Partial<Frame> = {}): Promise<Frame> {
    clearTimeout(this.retry);
    this.welcome = undefined;
    this.closeCode = undefined;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    return new Promise((resolve, reject) => {
      ws.on("open", () => {
        ws.send(JSON.stringify({ t: "hello", v: 1, token: this.token, device: { id: this.id, name: "测试手机", platform: "android" }, lastSeq: this.lastSeq, ...hello }));
      });
      ws.on("message", raw => {
        const frame = JSON.parse(raw.toString()) as Frame;
        this.frames.push(frame);
        if (frame.t === "welcome") {
          this.welcome = frame;
          resolve(frame);
          for (const pending of this.pending.values()) ws.send(JSON.stringify(pending));
        } else if (frame.t === "accepted") {
          assert.ok(frame.clientId);
          this.accepted.add(frame.clientId);
          this.pending.delete(frame.clientId);
        } else if (frame.t === "ping" && this.answerPings) {
          ws.send(JSON.stringify({ t: "pong", ts: frame.ts }));
        } else if (typeof frame.seq === "number") {
          this.durable.set(`${frame.t}:${frame.key}`, frame);
          this.lastSeq = Math.max(this.lastSeq, frame.seq);
          if (this.autoAck) ws.send(JSON.stringify({ t: "ack", seq: frame.seq }));
        }
      });
      ws.on("error", () => {});
      ws.on("close", code => {
        this.closeCode = code;
        reject(Object.assign(new Error(`closed ${code}`), { code }));
        if (this.ws === ws && this.stayOnline) this.retry = setTimeout(() => { this.connect().catch(() => {}); }, 20);
      });
    });
  }

  raw(frame: unknown) { this.ws?.send(typeof frame === "string" ? frame : JSON.stringify(frame)); }

  /** Queues a frame until the host accepts it; resent after every reconnect. */
  submit(frame: Frame) {
    assert.ok(frame.clientId);
    this.pending.set(frame.clientId, frame);
    if (this.connected) (this.ws ?? assert.fail("Expected this.ws")).send(JSON.stringify(frame));
  }
  message(text: string, extra: Partial<Frame> = {}, clientId = randomUUID()) {
    this.submit({ t: "message", clientId, text, ...extra });
    return clientId;
  }
  action(key: string, buttonId: string, clientId = randomUUID()) {
    this.submit({ t: "action", clientId, key, buttonId });
    return clientId;
  }
  resend(clientId: string, frame: Frame) {
    this.pending.set(clientId, frame);
    if (this.connected) (this.ws ?? assert.fail("Expected this.ws")).send(JSON.stringify(frame));
  }

  async upload(bytes: Buffer, mime: string, name?: string, token = this.token) {
    const response = await fetch(`${this.base}/pa-app/files`, {
      method: "POST", body: new Uint8Array(bytes),
      headers: { "content-type": mime, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(name ? { "x-file-name": encodeURIComponent(name) } : {}) },
    });
    return { status: response.status, body: await response.json() as { id?: string; error?: string } };
  }

  async disconnect() {
    this.stayOnline = false;
    clearTimeout(this.retry);
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    // terminate() on CONNECTING emits error before close. Wait for actual cleanup.
    const closed = new Promise<void>(resolve => ws.once("close", () => resolve()));
    ws.terminate();
    await closed;
  }
}

export interface FixtureOptions {
  config?: AppConfig; binder?: Binder; dataDir?: string; server?: FakeWebServer;
  startRemoteVoiceCall?: Parameters<typeof createAppAdapter>[0]["startRemoteVoiceCall"];
}

export async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), "pa-app-test-"));
  const stateDir = join(dataDir, "pa-imgateway", "app");
  const server = options.server ?? await fakeWebServer();
  const config: AppConfig = { ackTimeoutMs: 300, helloTimeoutMs: 300, avatarPath: join(dataDir, "avatar.png"), ...options.config };
  const adapters: AppAdapter[] = [];
  const phones: FakePhone[] = [];
  const make = () => {
    const adapter = createAppAdapter({
      stateDir, webServer: server.webServer, config, binder: options.binder,
      startRemoteVoiceCall: options.startRemoteVoiceCall,
    });
    adapters.push(adapter);
    return adapter;
  };
  const adapter = make();
  const recorder = recordingSink();
  t.after(async () => {
    for (const phone of phones) await phone.disconnect();
    for (const a of adapters) await a.stop();
    if (!options.server) await server.close();
    if (!options.dataDir) await rm(dataDir, { recursive: true, force: true });
  });
  const code = (ttlMs = 60_000, now = Date.now()) => {
    const store = new Store(stateDir);
    try { return createPairCode(store, now, ttlMs).code; } finally { store.close(); }
  };
  const phone = (id?: string) => {
    const p = new FakePhone(server, id);
    phones.push(p);
    return p;
  };
  /** A paired, connected phone. */
  const online = async (id?: string) => {
    const p = phone(id);
    assert.equal((await p.pair(code())).status, 200);
    await p.connect();
    return p;
  };
  return { dataDir, stateDir, server, adapter, recorder, make, code, phone, online };
}

import { fail as invariantFailure } from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { saveAccount, type WeixinConfig } from "../src/config.ts";
import type { ChannelSink } from "../src/index.ts";

interface Call {
  url: URL;
  endpoint: string;
  method: string | undefined;
  headers: IncomingHttpHeaders;
  // 同时接收 JSON 和 CDN 密文，JSON 由各测试按协议断言。
  body: {
    [key: string]: unknown; aeskey: string; local_token_list: string[]; bot_spam_business_data: string; base_info: { bot_agent: string; channel_version: string }
    msg: { client_id: string; context_token: string; to_user_id: string; message_state: number; item_list: { type: number; text_item: { text: string } }[] }
  };
  bytes: Buffer;
}

type Handler = ((call: Call, response: ServerResponse) => void)
  | ((call: Call, response: ServerResponse) => object | string | Promise<object | string | undefined>);

export async function fakeBackend(t: TestContext) {
  const routes = new Map<string, Handler>();
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL((req.url ?? invariantFailure("Expected req.url")), "http://127.0.0.1");
      const endpoint = url.pathname.replace(/^\/ilink\/bot\//, "").replace(/^\//, "");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const body = req.headers["content-type"] === "application/json" ? JSON.parse(bytes.toString()) : undefined;
      const call = { url, endpoint, method: req.method, body, bytes, headers: req.headers };
      calls.push(call);
      const handler = routes.get(endpoint);
      const result = handler ? await handler(call, res) : { ret: 0 };
      if (result !== undefined && !res.destroyed && !res.writableEnded) {
        res.setHeader("Content-Type", "application/json");
        res.end(typeof result === "string" ? result : JSON.stringify(result));
      }
    } catch {
      if (!res.destroyed) res.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  t.after(close);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const base = `http://127.0.0.1:${address.port}`;
  const config: Partial<WeixinConfig> = {
    apiBaseUrl: base, acctBaseUrl: base, cdnBaseUrl: base + "/cdn", trustedHosts: ["127.0.0.1"],
    accountPollMs: 15, requestTimeoutMs: 800, longPollTimeoutMs: 50, reconnectBaseMs: 5, reconnectMaxMs: 25,
    partIntervalMs: 0, mediaIdleTimeoutMs: 150,
  };
  return {
    base, calls, config, close,
    on(endpoint: string, handler: Handler) { routes.set(endpoint, handler); },
    deliverOnce(...msgs: object[]) {
      routes.set("getupdates", () => {
        routes.set("getupdates", () => ({ ret: 0 }));
        return { msgs };
      });
    },
    seen(endpoint: string) { return calls.filter((call) => call.endpoint === endpoint); },
    login(dataDir: string, botId = "test-bot", token = "fixture-account-credential") {
      saveAccount(dataDir, { version: 1, ilinkBotId: botId, botToken: token, baseUrl: base,
        ilinkUserId: "test-owner", savedAt: new Date().toISOString() });
    },
  };
}

export function fixtureDir(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "pa-weixin-test-"));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

export function sampleMessage(message_id: string, text: string, extra: object = {}) {
  return { message_id, message_type: 1, from_user_id: "alice", context_token: "fixture-context",
    item_list: [{ type: 1, text_item: { text } }], ...extra };
}

export async function until(predicate: () => unknown, timeout = 3_000): Promise<void> {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error("等待测试中的异步事件超时");
    await wait(10);
  }
}

export function createSink(overrides: Partial<ChannelSink> = {}) {
  const messages: Parameters<ChannelSink["message"]>[0][] = [];
  const actions: Parameters<ChannelSink["action"]>[0][] = [];
  const states: Parameters<ChannelSink["state"]>[0][] = [];
  const sink: ChannelSink = {
    async message(message) { messages.push(message); },
    async action(action) { actions.push(action); },
    state(state) { states.push(state); },
    ...overrides,
  };
  return { sink, messages, actions, states };
}

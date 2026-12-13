import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createFeishuAdapter } from "../src/index.ts";
import type { ChannelAdapter, OutboundMessage } from "../src/types.ts";
import { APP_ID, BOT_ID, FAKE_SECRET, FakeFeishu, envelope, message } from "./fake-feishu/server.ts";

interface Injection {
  conversation?: string;
  senderId?: string;
  senderName?: string;
  mentionedBot?: boolean;
  replyTo?: string;
}

const failures = ["rate-limited", "auth", "network", "unsupported", "unknown", "timeout"] as const;
type Failure = typeof failures[number];

const suite = process.env.PA_TEST_HOST ? pathToFileURL(resolve(process.env.PA_TEST_HOST, "packages/conformance/src/index.ts")) :
  new URL("../../gateway/packages/conformance/src/index.ts", import.meta.url);
if (existsSync(suite)) {
  const { defineConformance } = await import(suite.href);
  defineConformance("Feishu adapter / host conformance", harness, { timeoutMs: 5_000, failures, ack: "durable-spool" });
} else {
  test("Feishu adapter / host conformance", { skip: "未找到 ../gateway/packages/conformance/src/index.ts" }, () => {});
}

async function harness({ dataDir }: { dataDir: string }) {
  const server = new FakeFeishu();
  // No idle keep-alive socket should survive closing the listener in the
  // generic "network" case. A reset on an established socket is ambiguous.
  server.http.maxRequestsPerSocket = 1;
  await server.start();
  let sequence = 0;
  let stopping = false;
  let offline = false;
  const payloads = new Map<string, object>();
  const acknowledged = new Set<string>();
  const sentInputs = new Map<string, OutboundMessage>();
  const editedInputs = new WeakMap<FakeFeishu["edits"][number], OutboundMessage>();
  const queued: string[] = [];
  const toWire = (id: string) => id.startsWith("oc_") || id.startsWith("ou_") ? id : `oc_${id}`;

  const make = (): ChannelAdapter => {
    const adapter = createFeishuAdapter({
      dataDir, config: { appId: APP_ID, appSecret: FAKE_SECRET, domain: server.url,
        rateLimits: { appQps: 500, conversationQps: 500 } },
      timeouts: { httpMs: 180, reconnectMs: 20 },
    });
    // The generic conformance suite uses abstract addresses such as "dm".
    // Translate those test addresses to real Feishu IM address shapes.
    return {
      ...adapter,
      send: async m => {
        const result = await adapter.send({ ...m, conversation: toWire(m.conversation) });
        if (result.ok) for (const id of result.messageIds) {
          if (m.partial) {
            const sent = server.messages.get(id);
            assert.equal(sent?.type, "interactive");
            assert.equal(JSON.parse(sent.content).config.update_multi, true);
          }
          if (!sentInputs.has(id)) sentInputs.set(id, m);
        }
        return result;
      },
      edit: async (conversation, id, m) => {
        const result = await adapter.edit!(toWire(conversation), id, { ...m, conversation: toWire(conversation) });
        if (result.ok) {
          const edit = server.edits.findLast(entry => entry.id === id);
          assert(edit);
          if (m.partial) assert.equal(edit.type, "interactive");
          editedInputs.set(edit, m);
        }
        return result;
      },
      stop: async () => { stopping = true; await adapter.stop(); },
    };
  };
  let adapter = make();

  const push = async (id: string) => {
    assert.equal((await server.push(payloads.get(id)!)).code, 200);
    acknowledged.add(id);
  };

  const inject = async (text: string, options: Injection = {}, type = "text", group = false): Promise<string> => {
    const platformId = `om_injected_${++sequence}`;
    const id = `feishu:${APP_ID}:${platformId}`;
    const resource = `key_${sequence}`;
    if (type !== "text") server.resources.set(resource, {
      body: Buffer.from("fixture"), mime: type === "image" ? "image/png" : "application/octet-stream",
    });
    payloads.set(id, message(platformId, {
      chat: toWire(options.conversation ?? "dm"), chatType: group ? "group" : "p2p",
      sender: options.senderId, senderName: options.senderName, parent: options.replyTo, type,
      content: type === "text" ? { text: options.mentionedBot ? `@_bot ${text}` : text }
        : { [type === "image" ? "image_key" : "file_key"]: resource },
      mentions: options.mentionedBot ? [{ key: "@_bot", name: "PA", id: { open_id: BOT_ID } }] : [],
    }));
    if (offline || stopping) queued.push(id);
    else await push(id);
    return id;
  };

  const items = (edits: boolean) => (edits ? server.edits : server.published)
    .map(m => {
      const content = JSON.parse(m.content);
      const input = edits ? editedInputs.get(m) : sentInputs.get(m.id);
      return { messageId: m.id, message: {
        key: input?.key ?? m.id, conversation: m.conversation.replace(/^oc_(?=dm(?:-|$))/, ""),
        text: m.type === "interactive" ? content.body.elements[0].content : content.text ?? "",
        partial: input?.partial,
        attachments: m.type === "image" && content.image_key ? input?.attachments?.filter(a => a.kind === "image") : undefined,
      } };
    });

  return {
    adapter,
    restart: async () => {
      await adapter.stop();
      adapter = make();
      stopping = false;
      return adapter;
    },
    stop: async () => { await adapter.stop(); await server.stop(); },
    platform: {
      injectText: inject,
      injectGroupText: (text: string, options: Injection) => inject(text, options, "text", true),
      injectImage: (options?: Injection) => inject("", options, "image"),
      injectVoice: (options?: Injection) => inject("", options, "audio"),
      injectFile: (options?: Injection) => inject("", options, "file"),
      redeliver: push,
      acks: () => [...acknowledged],
      clickButton: async (messageId: string, buttonId: string) => {
        const card = JSON.parse(server.messages.get(messageId)!.content);
        const value = card.body.elements.find((el: { tag: string }) => el.tag === "column_set")
          .columns.flatMap((col: { elements: unknown[] }) => col.elements)
          .find((e: { behaviors: Array<{ value: { b: string } }> }) => e.behaviors[0].value.b === buttonId)
          .behaviors[0].value;
        const ack = await server.push(envelope("card.action.trigger", {
          action: { value }, operator: { open_id: "ou_owner" },
          context: { open_chat_id: "oc_dm", open_message_id: messageId },
        }, "conformance-button"));
        assert.equal(ack.code, 200);
      },
      sent: () => items(false),
      edits: () => items(true),
      failNext: async (kind: Failure) => {
        if (kind === "network") { await server.stop(); return; }
        const fault = {
          "rate-limited": { status: 429 },
          auth: { code: 10014 },
          unsupported: { code: 230002 },
          unknown: { status: 503 },
          timeout: { pause: 420 },
        }[kind];
        server.fault = request => request.path.endsWith("/messages") ? fault : undefined;
      },
      disconnect: () => {
        offline = true;
        server.discoveryCode = 1;
        server.disconnect();
      },
      reconnect: async () => {
        if (stopping) return;
        server.discoveryCode = 0;
        const end = performance.now() + 2_000;
        while (!server.ws.clients.size) {
          assert(performance.now() < end, "SDK 未连接假飞书");
          await delay(8);
        }
        offline = false;
        for (const id of queued.splice(0)) await push(id);
      },
      connections: async () => {
        const end = performance.now() + 300;
        while (stopping && server.ws.clients.size && performance.now() < end) await delay(8);
        return server.ws.clients.size;
      },
    },
  };
}

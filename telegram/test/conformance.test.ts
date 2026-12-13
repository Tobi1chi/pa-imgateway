import assert from "node:assert/strict";
import { access, rmdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { Message, Update } from "@grammyjs/types";
import type { Attachment, ChannelAdapter, OutboundMessage, SendResult } from "../src/core/index.ts";
import { bot, callback, dm, eventually, fakeConnect, fixture, group, reject, untilClosed, update, user, type Call } from "./fake.ts";

type Failure = Extract<SendResult, { ok: false }>["reason"] | "timeout";

interface Injection {
  conversation?: string;
  senderId?: string;
  senderName?: string;
  mentionedBot?: boolean;
  replyTo?: string;
}

function aliasTable(defaultAlias: string, defaultId: number, nextId: () => number) {
  const aliases = new Map([[defaultAlias, defaultId]]);
  return {
    has: (alias: string) => aliases.has(alias),
    id(alias: string) {
      if (!aliases.has(alias)) aliases.set(alias, nextId());
      return aliases.get(alias)!;
    },
    alias(id: string | number) {
      return [...aliases].find(([, value]) => String(value) === String(id))?.[0] ?? String(id);
    },
  };
}

function visibleRich(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(visibleRich).join("");
  if (!content || typeof content !== "object") return "";
  const part = content as { text?: unknown; blocks?: unknown; items?: unknown; cells?: unknown };
  return visibleRich(part.text ?? part.blocks ?? part.items ?? part.cells);
}

async function createHarness({ t, dataDir }: { t: TestContext; dataDir: string }) {
  const { api, adapter, stop: stopFixture } = await fixture(t, dataDir);
  const proxy = await fakeConnect(t, api.port);
  let nextUpdate = 0;
  let nextChat = 1_000;
  let nextSender = 2_000;
  const privateChats = aliasTable("dm", dm.id, () => ++nextChat);
  const groups = aliasTable("group", group.id, () => -++nextChat);
  const senders = aliasTable("user", user.id, () => ++nextSender);
  const injections = new Map<string, Update>();
  const submissions = new Map<string, OutboundMessage>();
  const chatId = (alias: string) => String((groups.has(alias) ? groups : privateChats).id(alias));
  const chatAlias = (id: string | number) => (Number(id) < 0 ? groups : privateChats).alias(id);
  let fault: Exclude<Failure, "network"> | undefined;

  api.hooks.set("sendMessage", (call, res) => {
    const next = fault;
    fault = undefined;
    if (!next) return api.respond(call, res);
    if (next === "timeout") return untilClosed(res);
    const codes = { "window-closed": 403, "rate-limited": 429, auth: 401, unsupported: 400, unknown: 503 } as const;
    reject(res, codes[next], "fake conformance error", next === "rate-limited" ? 2 : undefined);
  });

  function channel(): ChannelAdapter {
    const actual = adapter({
      proxy: `http://127.0.0.1:${proxy.port}`, pollTimeoutSeconds: 10,
      requestTimeoutMs: 200, maxRateLimitWaitSeconds: 0,
    });
    return {
      ...actual,
      start: sink => actual.start({
        ...sink,
        message: message => sink.message({
          ...message, conversation: chatAlias(message.conversation),
          sender: { ...message.sender, id: senders.alias(message.sender.id) },
        }),
        action: action => sink.action({
          ...action, conversation: chatAlias(action.conversation), senderId: senders.alias(action.senderId),
        }),
      }),
      async send(message) {
        const result = await actual.send({ ...message, conversation: chatId(message.conversation) });
        if (result.ok) for (const id of result.messageIds) submissions.set(id, message);
        return result;
      },
      edit: (conversation, id, message) => {
        const idOnPlatform = chatId(conversation);
        return actual.edit!(idOnPlatform, id, { ...message, conversation: idOnPlatform });
      },
      typing: conversation => actual.typing!(chatId(conversation)),
    };
  }

  async function inject(fields: Partial<Message>, options: Injection = {}, isGroup = false) {
    const id = ++nextUpdate;
    const chat = isGroup
      ? { ...group, id: groups.id(options.conversation ?? "group") }
      : { ...dm, id: privateChats.id(options.conversation ?? "dm") };
    const from = { ...user, id: senders.id(options.senderId ?? "user"), first_name: options.senderName ?? user.first_name };
    const message = update(id, { ...fields, chat, from });
    if (options.replyTo) {
      message.message!.reply_to_message = {
        ...update(Number(options.replyTo), { chat }).message!, reply_to_message: undefined,
      };
    }
    const fullId = `telegram:${bot.id}:${chat.id}:${id}`;
    injections.set(fullId, message);
    api.add(message);
    return fullId;
  }

  const mediaKinds: Record<string, Attachment["kind"]> = { sendPhoto: "image", sendVoice: "voice", sendDocument: "file" };
  function snapshot(call: Call, messageId: string) {
    const sent = submissions.get(messageId);
    const kind = mediaKinds[call.method];
    const attachments = call.multipart && kind ? sent?.attachments?.filter(attachment => attachment.kind === kind) : undefined;
    return {
      messageId,
      message: {
        key: sent?.key ?? messageId,
        conversation: chatAlias(call.body.chat_id),
        text: call.body.text ?? call.body.caption ?? visibleRich(call.body.rich_message),
        ...(attachments?.length ? { attachments } : {}),
      } satisfies OutboundMessage,
    };
  }

  let closing: Promise<void> | undefined;
  return {
    adapter: channel(),
    restart: async () => channel(),
    stop: () => closing ??= (async () => {
      await stopFixture();
      await proxy.close();
      await rmdir(dataDir);
    })(),
    platform: {
      injectText: (text: string, options?: Injection) => inject({ text }, options),
      injectImage(options?: Injection) {
        api.files.set("conformance-photo", "fake photo data");
        return inject({ text: undefined, photo: [
          { file_id: "conformance-photo", file_unique_id: "photo", width: 25, height: 25 },
        ] }, options);
      },
      injectVoice(options?: Injection) {
        api.files.set("conformance-voice", "fake voice data");
        return inject({ text: undefined, voice: {
          file_id: "conformance-voice", file_unique_id: "voice", duration: 1, mime_type: "audio/ogg",
        } }, options);
      },
      injectFile(options?: Injection) {
        api.files.set("conformance-file", "fake document data");
        return inject({ text: undefined, document: {
          file_id: "conformance-file", file_unique_id: "file", file_name: "test.txt", mime_type: "text/plain",
        } }, options);
      },
      injectGroupText(text: string, options?: Injection) {
        const mention = `@${bot.username}`;
        return inject(options?.mentionedBot ? {
          text: `${mention} ${text}`, entities: [{ type: "mention", offset: 0, length: mention.length }],
        } : { text }, options, true);
      },
      async redeliver(id: string) {
        const raw = injections.get(id);
        assert(raw);
        api.add(raw);
      },
      async clickButton(messageId: string, buttonId: string) {
        const sent = api.calls.find(call => String(call.messageId) === messageId);
        const label = submissions.get(messageId)?.buttons?.find(button => button.id === buttonId)?.label;
        const keyboard = sent?.body.reply_markup?.inline_keyboard as Array<Array<{ text: string; callback_data: string }>> | undefined;
        const data = keyboard?.flat().find(button => button.text === label)?.callback_data;
        assert(sent && data);
        const id = ++nextUpdate;
        const message = update(id, { message_id: Number(messageId), chat: { ...dm, id: sent.body.chat_id } }).message!;
        api.add(callback(id, data, message));
      },
      sent: () => api.calls.flatMap(call => call.messageId === undefined ? [] : [snapshot(call, String(call.messageId))]),
      edits: () => api.calls.filter(call => call.method === "editMessageText" || call.method === "editMessageCaption")
        .map(call => snapshot(call, String(call.body.message_id))),
      async failNext(kind: Failure) {
        if (kind === "network") {
          await eventually(() => api.waitingPolls > 0);
          // A long poll is already holding its tunnel. The three fresh send attempts fail to connect.
          proxy.controls.refuse = 3;
        } else {
          fault = kind;
        }
      },
      disconnect() {
        proxy.controls.refuse = Infinity;
        api.dropConnections();
      },
      reconnect() {
        proxy.controls.refuse = 0;
      },
      acks() {
        const offset = Math.max(0, ...api.log("getUpdates").map(call => Number(call.body.offset ?? 0)));
        return [...injections].flatMap(([id, raw]) => raw.update_id < offset ? [id] : []);
      },
      async connections() {
        await eventually(() => api.openSockets === 0, "stop 后假 Bot API 的连接仍未关闭", 500);
        return api.openSockets;
      },
    },
  };
}

const override = process.env.PA_CONFORMANCE_SUITE;
const suite = override ? pathToFileURL(resolve(override))
  : new URL("../../gateway/packages/conformance/src/index.ts", import.meta.url);
const available = await access(suite).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
  throw error;
});
if (available) {
  const { defineConformance } = await import(suite.href) as {
    defineConformance(name: string, create: typeof createHarness): void;
  };
  defineConformance("Telegram 通道一致性", createHarness);
} else {
  test("Telegram 通道一致性", { skip: "找不到网关一致性套件，可用 PA_CONFORMANCE_SUITE 指定源码入口。" }, () => {});
}

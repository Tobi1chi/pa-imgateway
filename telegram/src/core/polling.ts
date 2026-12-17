import { fail as invariantFailure } from "node:assert/strict";
import type { BotFullInfo, Message, Update } from "@grammyjs/types";
import { Inbox, translateAction, userMessage } from "./inbound.ts";
import { ApiError, TransportError, type TelegramTransport } from "./transport.ts";
import { StateStoreError, type Cursor, type Store } from "./store.ts";
import type { ChannelSink } from "./types.ts";
import { abortable, backoff, delay } from "./util.ts";

const expireOffsetMs = 6 * 86_400_000;
type State = Parameters<ChannelSink["state"]>[0];

interface BatchItem {
  update: Update;
  done: boolean;
  commitThrough?: number;
  buttonId?: string;
}

interface PollOptions {
  transport: TelegramTransport;
  stateDir: string;
  scope: string;
  store: () => Store;
  sink: ChannelSink;
  signal: AbortSignal;
  deliverySignal: AbortSignal;
  state: (state: State) => void;
  needsLogin: () => void;
  warn: (text: string) => void;
}

export async function poll(options: PollOptions) {
  const { transport, signal, deliverySignal, sink } = options;
  const config = transport.config;
  const retry = (attempt: number) => backoff(attempt, config.retryBaseMs, config.retryMaxMs);
  const pending = new Map<number, BatchItem>();
  let bot: BotFullInfo | undefined;
  let inbox: Inbox | undefined;
  let cursor: Cursor = { offset: null, seen: 0 };
  let resetWebhook = true;
  let short = true;
  let networkAttempts = 0;

  const save = (next: Cursor) => {
    options.store().saveCursor(String((bot ?? invariantFailure("Expected bot")).id), next);
    cursor = next;
  };
  const sorted = () => [...pending.values()].sort((a, b) => a.update.update_id - b.update.update_id);
  const acknowledge = () => {
    const batch = sorted();
    let through = -Infinity;
    let count = 0;
    for (const [index, item] of batch.entries()) {
      if (!item.done) break;
      through = Math.max(through, item.commitThrough ?? item.update.update_id);
      if (item.update.update_id >= through) count = index + 1;
    }
    if (!count) return;
    save({ ...cursor, offset: batch[count - 1].update.update_id + 1 });
    for (const item of batch.slice(0, count)) pending.delete(item.update.update_id);
  };

  async function fetchBatch(seconds: number) {
    if (!pending.size && cursor.seen && Date.now() - cursor.seen >= expireOffsetMs) {
      save({ offset: null, seen: 0 });
    }
    const updates = await transport.call(signal, (api, request) => api.getUpdates({
      ...(cursor.offset === null ? {} : { offset: cursor.offset }),
      allowed_updates: ["message", "callback_query"], timeout: seconds, limit: 100,
    }, request), transport.pollTimeout(seconds));
    signal.throwIfAborted();
    if (!Array.isArray(updates)) throw new TransportError();
    options.state({ status: "connected" });
    let added = false;
    for (const update of updates) {
      if ((cursor.offset !== null && update.update_id < cursor.offset) || pending.has(update.update_id)) continue;
      const item: BatchItem = { update, done: false };
      pending.set(update.update_id, item);
      added = true;
      const query = update.callback_query;
      if (!query) continue;
      const data = "data" in query ? query.data : undefined;
      const buttonId = query.message ? options.store().decodeButton(options.scope, data) : undefined;
      item.buttonId = buttonId;
      void transport.call(signal, (api, request) => api.answerCallbackQuery({
        callback_query_id: query.id,
        ...(buttonId === undefined ? { text: "这个按钮已经失效了" } : {}),
      }, request), Math.min(config.requestTimeoutMs, 10_000)).catch(() => {});
    }
    if (added) {
      save({ ...cursor, seen: Date.now() });
    }
  }

  function album(first: Message, bot: BotFullInfo) {
    return sorted().filter(item => {
      const next = item.update.message;
      return !item.done && next?.media_group_id === first.media_group_id
        && next?.chat.id === first.chat.id && userMessage(next, bot);
    });
  }

  async function deliver(batch: BatchItem[], bot: BotFullInfo, inbox: Inbox) {
    const { update, buttonId } = batch[0];
    const messages = update.message && userMessage(update.message, bot)
      ? batch.map(item => (item.update.message ?? invariantFailure("Expected item.update.message"))) : [];
    let attempts = 0;
    while (!signal.aborted) {
      let translating = true;
      try {
        const message = messages.length ? await inbox.translate(messages, signal) : undefined;
        const action = update.callback_query && buttonId !== undefined
          ? translateAction(update.callback_query, buttonId, bot) : undefined;
        translating = false;
        signal.throwIfAborted();
        if (message) await abortable(sink.message(message), deliverySignal);
        else if (action) await abortable(sink.action(action), deliverySignal);
      } catch (error) {
        if (signal.aborted) return;
        if (translating && error instanceof ApiError && error.code === 401) throw error;
        if (translating) {
          options.state({ status: "reconnecting", detail: "Telegram 的附件暂时下不来，稍后再试。" });
        } else if (!attempts) {
          options.warn("通道网关暂时没收下 Telegram 消息，稍后会按原顺序重试。");
        }
        await delay(retry(attempts++), signal);
        continue;
      }
      // An album commits as a unit even if another update was queued between its parts.
      batch[0].commitThrough = batch[batch.length - 1].update.update_id;
      batch.forEach(item => { item.done = true; });
      acknowledge();
      inbox.completed(messages);
      if (attempts && !signal.aborted) options.state({ status: "connected" });
      return;
    }
  }

  while (!signal.aborted) {
    try {
      if (!bot || !inbox) {
        const identity = await transport.call(signal, (api, request) => api.getMe(request));
        signal.throwIfAborted();
        if (!Number.isSafeInteger(identity?.id) || !identity.username) throw new TransportError();
        cursor = options.store().cursor(String(identity.id)) ?? cursor;
        bot = identity;
        inbox = new Inbox(options.stateDir, transport, bot);
      }
      if (resetWebhook) {
        await transport.call(signal, (api, request) => api.deleteWebhook({ drop_pending_updates: false }, request));
        resetWebhook = false;
      }
      acknowledge();
      if (!pending.size || short) {
        const seconds = short ? 0 : config.pollTimeoutSeconds;
        await fetchBatch(seconds);
        short = false;
        networkAttempts = 0;
        if (!pending.size) {
          // A self-hosted server can return immediately even with a long timeout.
          await delay(seconds ? 20 : 50, signal);
          continue;
        }
      }
      const first = sorted().find(item => !item.done) ?? invariantFailure("Expected sorted");
      const message = first.update.message;
      let batch = [first];
      if (message?.media_group_id && userMessage(message, bot)) {
        batch = album(message, bot);
        for (;;) {
          await delay(config.mediaGroupDelayMs, signal);
          await fetchBatch(0);
          const expanded = album(message, bot);
          if (expanded.length === batch.length) break;
          batch = expanded;
        }
      }
      await deliver(batch, bot, inbox);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof StateStoreError) {
        options.state({ status: "failed", detail: error.message });
        return;
      }
      if (error instanceof ApiError && [401, 404].includes(error.code)) {
        options.needsLogin();
        return;
      }
      short = true;
      let detail = "暂时连不上 Telegram，将自动重连。请检查网络和代理。";
      let wait = retry(networkAttempts++);
      if (error instanceof ApiError && error.code === 409) {
        resetWebhook ||= error.webhook;
        detail = error.webhook
          ? "这个 Bot 设置了 webhook，正在重新切换到长轮询。"
          : "别处也在用这个 Bot 收消息。请关掉另一个轮询实例，当前通道会自动重试。";
      } else if (error instanceof ApiError && error.code === 429) {
        wait = error.retryAfterMs;
        detail = "Telegram 要求放慢收取频率，等待后会自动继续。";
      } else if (error instanceof TransportError && error.proxy) {
        detail = "Telegram 代理连不上，将自动重连。请检查代理地址、密码和运行状态。";
      }
      options.state({ status: "reconnecting", detail });
      await delay(wait, signal).catch(() => {});
    }
  }
}

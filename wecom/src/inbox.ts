import { fail as invariantFailure } from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { Options } from "./config.ts";
import { download, type MediaSource } from "./media.ts";
import type { Content, Incoming, IncomingFrame } from "./protocol.ts";
import type { Store, InboxRow } from "./store.ts";
import { stripMention } from "./text.ts";
import type { ChannelSink, InboundAction, InboundMessage } from "./types.ts";

export interface Choices {
  key: string;
  buttons: Record<string, { id: string; messageId: string }>;
  starts: number;
  expires: number;
}

type Delivery = { message: InboundMessage } | { action: InboundAction };
type Address = Pick<InboundMessage, "id" | "channel" | "account" | "conversation" | "at" | "isGroup" | "sender" | "mentionedBot">;

export function address(body: Incoming, options: Options, received: number, fallbackId?: string): Address | undefined {
  const sender = body.from?.userid;
  const isGroup = body.chattype === "group" || (!!body.chatid && body.chattype !== "single");
  const chatId = isGroup ? body.chatid : sender;
  const msgid = body.msgid || fallbackId;
  if (!chatId || !sender || !msgid) return;
  const created = Number(body.create_time);
  const epoch = created > 0 ? created * (created < 1e12 ? 1_000 : 1) : received;
  const date = new Date(epoch);
  return {
    id: `wecom:${options.botId}:${msgid}`, channel: "wecom", account: options.botId,
    conversation: `${isGroup ? "group" : "single"}:${chatId}`, at: Number.isFinite(date.getTime()) ? date.toISOString() : new Date(received).toISOString(),
    isGroup, sender: { id: sender }, ...(isGroup && { mentionedBot: true }),
  };
}

function content(value: Content, quote = false): { lines: string[]; media: MediaSource[] } {
  switch (value.msgtype) {
    case "text": return { lines: [value.text?.content ?? ""], media: [] };
    case "voice": return { lines: [value.voice?.content || "[收到了一条语音，企业微信未提供转写。]"], media: [] };
    case "mixed": {
      const items = (value.mixed?.msg_item ?? []).map(item => content(item, quote));
      return { lines: items.flatMap(item => item.lines), media: items.flatMap(item => item.media) };
    }
    case "image":
    case "file":
    case "video": return { lines: quote ? [`[${{ image: "图片", file: "文件", video: "视频" }[value.msgtype]}]`] : [],
      media: [{ kind: value.msgtype, value: value[value.msgtype] ?? {} }] };
    default: return { lines: [`[收到了一条暂不支持的消息（${value.msgtype ?? "缺少类型"}）。]`], media: [] };
  }
}

export class Inbox {
  options: Options;
  store: Store;
  sink: ChannelSink;
  signal: AbortSignal;
  workers = new Set<string>();
  preparing = new Map<string, Promise<Delivery>>();
  slots: Array<() => void> = [];
  downloads = 0;

  constructor(options: Options, store: Store, sink: ChannelSink, signal: AbortSignal) {
    this.options = options;
    this.store = store;
    this.sink = sink;
    this.signal = signal;
  }

  restore() {
    for (const row of this.store.pending()) this.enqueue(row);
  }

  receive(frame: IncomingFrame, received: number) {
    const body = frame.body ?? invariantFailure("Expected frame.body");
    if (body.compat_info != null) {
      this.options.log("info", "已忽略企业微信的兼容性消息。");
      return;
    }
    const info = address(body, this.options, received, frame.headers.req_id);
    if (!info) return;
    const { id, conversation } = info;
    const payload = { info, body };
    const row = this.store.transaction(() => {
      const action = this.choice(info, body, received);
      const lane = action ? "action" : "message";
      const inserted = this.store.receive({ id, conversation, lane, received }, action ? { action } : payload);
      if (inserted) {
        this.store.set("seen", conversation, true);
        this.store.newReply({ id, conversation, reqId: frame.headers.req_id, received: Math.min(received, Date.parse(info.at)) });
        if (action) {
          this.store.delete("choices", conversation);
          this.store.ready(id, { action });
        }
      }
      return inserted ? { id, conversation, lane, received, next: 0, attempts: 0,
        ready: action ? JSON.stringify({ action }) : null, payload: JSON.stringify(payload) } satisfies InboxRow : undefined;
    });
    if (row) this.enqueue(row);
  }

  action(action: InboundAction, received: number) {
    const row = { id: action.id, conversation: action.conversation, lane: "action", received } as const;
    if (!this.store.receive(row, { action })) return false;
    this.store.ready(action.id, { action });
    return true;
  }

  enqueue(row: InboxRow) {
    if (row.lane === "message" && !row.ready) void this.prepare(row).catch(() => {});
    this.wake(row.lane, row.conversation);
  }

  wake(lane: InboxRow["lane"], conversation: string) {
    const key = `${lane}/${conversation}`;
    if (this.signal.aborted || this.workers.has(key)) return;
    this.workers.add(key);
    void this.run(lane, conversation).catch(() => {
      if (!this.signal.aborted) this.options.log("error", "企业微信收件箱暂时无法读取。");
    }).finally(() => {
      this.workers.delete(key);
      if (!this.signal.aborted && this.store.head(lane, conversation)) {
        this.wake(lane, conversation);
      }
    });
  }

  async run(lane: InboxRow["lane"], conversation: string) {
    while (!this.signal.aborted) {
      const row = this.store.head(lane, conversation);
      if (!row) return;
      if (row.next > Date.now()) await delay(row.next - Date.now(), undefined, { signal: this.signal });
      try {
        const delivery = row.ready ? JSON.parse(row.ready) as Delivery : await this.prepare(row);
        this.signal.throwIfAborted();
        if ("action" in delivery) await this.sink.action(delivery.action);
        else await this.sink.message(delivery.message);
        if (!this.signal.aborted) this.store.done(row.id);
      } catch {
        if (this.signal.aborted) return;
        this.options.log("warn", "企业微信消息暂未交给网关，已保留并将重试。");
        const wait = Math.min(this.options.timings.sinkRetryMaxMs,
          this.options.timings.sinkRetryBaseMs * 2 ** Math.min(row.attempts, 30));
        this.store.retry(row.id, row.attempts + 1, Date.now() + wait);
      }
    }
  }

  prepare(row: InboxRow) {
    const existing = this.preparing.get(row.id);
    if (existing) return existing;
    const task = this.normalize(row).finally(() => this.preparing.delete(row.id));
    this.preparing.set(row.id, task);
    return task;
  }

  async fetch(source: MediaSource) {
    if (this.downloads < 3) this.downloads++;
    else await new Promise<void>(resolve => this.slots.push(resolve));
    try {
      this.signal.throwIfAborted();
      return await download(source, this.options, this.signal);
    } finally {
      const next = this.slots.shift();
      if (next) next();
      else this.downloads--;
    }
  }

  async normalize(row: InboxRow): Promise<Delivery> {
    const { body, info } = JSON.parse(row.payload) as { body: Incoming; info: Address };
    const own = content(body);
    const quote = body.quote && content(body.quote, true);
    const text = info.isGroup ? stripMention(own.lines.join("\n"), this.options.botName) : own.lines.join("\n");
    const quoted = quote?.lines.join("\n").split(/\r?\n/).map(line => `> ${line}`).join("\n");
    const sources = [...own.media, ...(quote?.media ?? [])];
    const keys = sources.map((_, i) => JSON.stringify([row.id, i]));
    const media = await Promise.all(sources.map(async (source, i) => {
      const key = keys[i];
      const existing = this.store.get<Awaited<ReturnType<typeof download>>>("download", key);
      if (existing) return existing;
      const result = await this.fetch(source);
      this.signal.throwIfAborted();
      this.store.set("download", key, result);
      return result;
    }));
    this.signal.throwIfAborted();
    const delivery: Delivery = { message: {
      ...info,
      text: [quoted, text, ...media.map(item => item.note)].filter(Boolean).join("\n\n"),
      attachments: media.flatMap(item => item.attachment ? [item.attachment] : []),
    } };
    this.store.transaction(() => {
      this.store.ready(row.id, delivery);
      for (const key of keys) this.store.delete("download", key);
    });
    return delivery;
  }

  choice(info: Address, body: Incoming, received: number): InboundAction | undefined {
    if (body.msgtype !== "text" || body.quote || !body.text?.content) return;
    const text = info.isGroup ? stripMention(body.text.content, this.options.botName) : body.text.content;
    if (!/^[0-9０-９]+$/.test(text.trim())) return;
    const choices = this.store.get<Choices>("choices", info.conversation);
    if (!choices || choices.expires <= received || choices.starts > received) return;
    const button = choices.buttons[String(Number(text.trim().normalize("NFKC")))];
    if (!button) return;
    const { id, channel, account, conversation, sender, at } = info;
    return { id, channel, account, conversation, at, senderId: sender.id,
      messageId: button.messageId, buttonId: button.id, key: choices.key };
  }
}

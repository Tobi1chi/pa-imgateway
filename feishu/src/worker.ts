import { incomingAction, incomingMessage, normalize, obj, restorePreparedMessage, str, type Incoming } from "./inbound.ts";
import { download } from "./media.ts";
import type { Store, SpoolRow } from "./store.ts";
import type { ChannelSink, FeishuOptions, InboundAction, InboundMessage } from "./types.ts";
import type { FeishuHttp } from "./http.ts";
import { DEFAULT_DOWNLOAD_BYTES } from "./timing.ts";
import type { Typing } from "./typing.ts";

export class Worker {
  private readonly store: Store;
  private readonly sink: ChannelSink;
  private readonly http: FeishuHttp;
  private readonly typing: Typing;
  private readonly options: FeishuOptions;
  private readonly now: () => number;
  private readonly busy = new Set<string>();
  private readonly preparing = new Set<Promise<InboundMessage>>();
  private timer?: NodeJS.Timeout;
  private botTimer?: NodeJS.Timeout;
  private initialBot?: Promise<void>;
  private botId?: string;
  private botAttempts = 0;
  private nextPrune = -Infinity;

  constructor(store: Store, sink: ChannelSink, http: FeishuHttp, typing: Typing, options: FeishuOptions) {
    this.store = store;
    this.sink = sink;
    this.http = http;
    this.typing = typing;
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    this.initialBot = this.findBot();
    this.wake();
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    clearTimeout(this.botTimer);
    await Promise.allSettled([...this.preparing, this.initialBot]);
  }

  onMessage(raw: unknown): void {
    this.http.signal.throwIfAborted();
    const payload = incomingMessage(raw, this.store.account, this.now());
    if (!payload || payload.message.sender.id === this.botId) return;
    this.store.enqueue({ kind: "message", payload }, this.now());
    this.wake();
  }

  onAction(raw: unknown): { toast: { type: "success"; content: string } } | undefined {
    this.http.signal.throwIfAborted();
    const payload = incomingAction(raw, this.store.account, this.now());
    if (!payload) return undefined;
    this.store.enqueue({ kind: "action", payload }, this.now());
    this.wake();
    return { toast: { type: "success", content: "收到" } };
  }

  private async findBot(): Promise<void> {
    try {
      const result = obj(await this.http.request("GET", "/open-apis/bot/v3/info"));
      this.botId = str(obj(result.bot ?? obj(result.data).bot).open_id) || undefined;
      if (this.botId || this.http.signal.aborted) return;
    } catch {
      if (this.http.signal.aborted) return;
    }
    const base = this.options.timeouts?.reconnectMs ?? 1_000;
    this.botTimer = setTimeout(() => void this.findBot(), Math.min(60_000, base * 2 ** Math.min(this.botAttempts++, 16)));
  }

  private wake(): void {
    if (this.http.signal.aborted) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), 0);
  }

  private run(): void {
    if (this.http.signal.aborted) return;
    let next = Infinity;
    const now = this.now();
    if (now >= this.nextPrune) {
      this.nextPrune = now + 60 * 60_000;
      try {
        this.store.prune(now);
      } catch {
        this.options.log?.("warn", "飞书暂时无法清理已交付的附件和去重记录。");
      }
    }
    try {
      for (const row of this.store.heads()) {
        if (this.busy.has(row.conversation)) continue;
        if (row.due <= now) {
          this.busy.add(row.conversation);
          void this.deliver(row);
        } else {
          next = Math.min(next, row.due - now);
        }
      }
    } catch {
      this.options.log?.("error", "飞书收件队列暂时无法读取，将重试。");
      next = 1_000;
    }
    if (this.http.signal.aborted) return;
    const queued = Number.isFinite(next) ? Math.min(next, 60_000) : Infinity;
    this.timer = setTimeout(() => this.run(), Math.min(queued, this.nextPrune - now));
    this.timer.unref();
  }

  private async deliver(row: SpoolRow): Promise<void> {
    try {
      if (row.kind === "action") {
        await this.sink.action(JSON.parse(row.payload) as InboundAction);
      } else {
        const incoming = JSON.parse(row.payload) as Incoming;
        if (incoming.mentions.length && !this.botId) await this.initialBot;
        if (this.http.signal.aborted) return;
        if (this.botId !== incoming.message.sender.id) {
          const message = row.prepared
            ? restorePreparedMessage(incoming, JSON.parse(row.prepared) as InboundMessage)
            : await this.prepareTracked(row, incoming);
          if (this.http.signal.aborted) return;
          this.store.remember(row.seq, incoming);
          await this.sink.message(message);
        }
      }
      if (!this.http.signal.aborted) this.store.done(row.seq, this.now());
    } catch {
      if (this.http.signal.aborted) return;
      const base = this.options.timeouts?.reconnectMs ?? 1_000;
      try {
        this.store.retry(row.seq, this.now() + Math.min(60_000, base * 2 ** Math.min(row.attempts, 16)));
      } catch {
        this.options.log?.("error", "飞书收件队列暂时无法保存重试进度。");
        this.busy.delete(row.conversation);
        if (!this.http.signal.aborted) {
          clearTimeout(this.timer);
          this.timer = setTimeout(() => this.run(), 1_000);
        }
        return;
      }
      this.options.log?.("warn", "飞书入站消息或按钮暂时处理失败，已安排重试。");
    } finally {
      if (this.busy.delete(row.conversation)) this.wake();
    }
  }

  private async prepareTracked(row: SpoolRow, incoming: Incoming): Promise<InboundMessage> {
    const pending = this.prepare(row, incoming);
    this.preparing.add(pending);
    try {
      return await pending;
    } finally {
      this.preparing.delete(pending);
    }
  }

  private async prepare(row: SpoolRow, incoming: Incoming): Promise<InboundMessage> {
    const { message, resources } = normalize(incoming, this.botId);
    if (resources.length) {
      const limit = this.options.config.maxDownloadBytes ?? DEFAULT_DOWNLOAD_BYTES;
      const finishTyping = !message.isGroup || message.mentionedBot
        ? this.typing.duringDownload(message.conversation, incoming.platformId) : undefined;
      try {
        for (const [index, resource] of resources.entries()) {
          const { attachment, note } = await download(this.http, this.options.dataDir, row.seq, index, incoming.platformId, resource, limit);
          if (attachment) message.attachments.push(attachment);
          if (note) message.text = [message.text, note].filter(Boolean).join("\n");
        }
      } finally {
        finishTyping?.();
      }
    }
    this.http.signal.throwIfAborted();
    this.store.prepare(row.seq, message);
    return message;
  }
}

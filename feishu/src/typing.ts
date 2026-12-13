import { messagePath, type FeishuHttp } from "./http.ts";
import { obj, str } from "./inbound.ts";
import type { Store } from "./store.ts";

interface Reaction {
  messageId: string;
  reactionId: Promise<string>;
  timeout?: NodeJS.Timeout;
  downloading: boolean;
}

export class Typing {
  private readonly http: FeishuHttp;
  private readonly store: Store;
  private readonly emoji: string | false;
  private readonly active = new Map<string, Reaction>();
  private readonly removing = new Set<Promise<void>>();
  private closed = false;

  constructor(http: FeishuHttp, store: Store, emoji: string | false) {
    this.http = http;
    this.store = store;
    this.emoji = emoji;
  }

  async show(conversation: string): Promise<void> {
    if (this.closed || !this.emoji || this.active.has(conversation)) return;
    const messageId = this.store.recent(conversation)?.platformId;
    if (!messageId) return;
    await this.add(conversation, messageId, false).reactionId;
  }

  duringDownload(conversation: string, messageId: string): () => void {
    if (this.closed || !this.emoji) return () => {};
    let entry: Reaction | undefined;
    const timer = setTimeout(() => {
      if (this.closed) return;
      const current = this.active.get(conversation);
      if (current?.messageId === messageId) {
        clearTimeout(current.timeout);
        current.downloading = true;
        entry = current;
      } else {
        entry = this.add(conversation, messageId, true, this.clear(conversation));
      }
    }, 1_000);
    timer.unref();
    return () => {
      clearTimeout(timer);
      if (entry && this.active.get(conversation) === entry) {
        entry.downloading = false;
        this.expire(conversation, entry);
      }
    };
  }

  private add(conversation: string, messageId: string, downloading: boolean, after = Promise.resolve()): Reaction {
    const reactionId = after.then(() => this.closed ? undefined : this.http.request("POST", `${messagePath(messageId)}/reactions`, {
      data: { reaction_type: { emoji_type: this.emoji } },
    })).then(result => str(obj(obj(result).data).reaction_id), () => "");
    const entry: Reaction = { messageId, reactionId, downloading };
    this.active.set(conversation, entry);
    if (!downloading) this.expire(conversation, entry);
    void reactionId.then(id => {
      if (!id && this.active.get(conversation) === entry) {
        clearTimeout(entry.timeout);
        this.active.delete(conversation);
      }
    });
    return entry;
  }

  private expire(conversation: string, entry: Reaction): void {
    entry.timeout = setTimeout(() => void this.clear(conversation), 60_000);
    entry.timeout.unref();
  }

  clear(conversation: string): Promise<void> {
    const entry = this.active.get(conversation);
    if (!entry || entry.downloading && !this.closed) return Promise.resolve();
    this.active.delete(conversation);
    clearTimeout(entry.timeout);
    const task = entry.reactionId.then(async id => {
      if (id) await this.http.request("DELETE", `${messagePath(entry.messageId)}/reactions/${encodeURIComponent(id)}`);
    }).then(() => {}, () => {}).finally(() => this.removing.delete(task));
    this.removing.add(task);
    return task;
  }

  async stop(): Promise<void> {
    this.closed = true;
    for (const conversation of this.active.keys()) void this.clear(conversation);
    await Promise.allSettled(this.removing);
  }
}

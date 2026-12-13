import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Attachment, ChannelAdapter, ChannelSink, InboundMessage, OutboundMessage, SendResult } from "@pa-imgateway/core";
import type { ConformanceHarness, FailureKind, Injection, SentItem } from "./driver.ts";

const capabilities: ChannelAdapter["capabilities"] = {
  markdown: true, buttons: true, edit: true, typing: true, threads: true,
  inbound: ["text", "image", "voice", "file"], outbound: ["text", "image", "voice", "file"],
  maxTextLength: 512, proactive: { mode: "always" }, idempotentSend: true,
};

export class FakePlatform {
  readonly id: ChannelAdapter["id"];
  readonly directory: string;
  private sink?: ChannelSink;
  private ready = true;
  private serial: number;
  private readonly messages = new Map<string, InboundMessage>();
  private readonly acknowledged = new Set<string>();
  private readonly published: SentItem[] = [];
  private readonly changes: SentItem[] = [];
  private readonly keys = new Map<string, string[]>();
  private readonly failures: FailureKind[] = [];
  readonly typings: string[] = [];

  constructor(dataDir: string, id: ChannelAdapter["id"] = "feishu", initialSerial = 0) {
    this.directory = dataDir;
    this.id = id;
    this.serial = initialSerial;
  }

  async attach(sink: ChannelSink) {
    this.sink = sink;
    sink.state({ status: this.ready ? "connected" : "reconnecting" });
    if (this.ready) await this.replay();
  }
  detach(sink: ChannelSink | undefined) { if (this.sink === sink) this.sink = undefined; }
  connections() { return this.sink ? 1 : 0; }
  sent() { return structuredClone(this.published); }
  edits() { return structuredClone(this.changes); }
  acks() { return [...this.acknowledged]; }
  failNext(kind: FailureKind) { this.failures.push(kind); }
  disconnect() { this.ready = false; this.sink?.state({ status: "reconnecting" }); }
  async reconnect() {
    this.ready = true;
    this.sink?.state({ status: "connected" });
    await this.replay();
  }
  private async replay() {
    for (const id of this.messages.keys()) if (!this.acknowledged.has(id)) await this.redeliver(id);
  }
  async redeliver(id: string) {
    const m = this.messages.get(id);
    const sink = this.sink;
    if (!this.ready || !m || !sink) return;
    try {
      await sink.message(structuredClone(m));
      this.acknowledged.add(id);
    } catch { /* 平台保留未确认的消息。 */ }
  }
  async injectText(text: string, options: Injection = {}) { return this.inject(text, false, [], options); }
  async injectGroupText(text: string, options: Injection = {}) { return this.inject(text, true, [], options); }
  async injectImage(options: Injection = {}) { return this.injectAttachment("image", "image/png", options); }
  async injectVoice(options: Injection = {}) { return this.injectAttachment("voice", "audio/ogg", options); }
  async injectFile(options: Injection = {}) { return this.injectAttachment("file", "application/pdf", options); }
  private async injectAttachment(kind: Attachment["kind"], mime: string, options: Injection) {
    await mkdir(this.directory, { recursive: true });
    const path = join(this.directory, `${randomUUID()}.${mime.split("/")[1]}`);
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC";
    await writeFile(path, kind === "image" ? Buffer.from(png, "base64") : Buffer.from("fixture"));
    return this.inject("", false, [{ kind, path, mime }], options);
  }
  private async inject(text: string, isGroup: boolean, attachments: Attachment[], options: Injection) {
    const account = options.account ?? "bot";
    const id = `${this.id}:${account}:${++this.serial}`;
    const message: InboundMessage = {
      id, channel: this.id, account, conversation: options.conversation ?? (isGroup ? "group" : "dm"),
      isGroup, sender: { id: options.senderId ?? "owner", name: options.senderName ?? "主人" },
      at: new Date().toISOString(), text, attachments,
      ...(options.mentionedBot === undefined ? {} : { mentionedBot: options.mentionedBot }),
      ...(options.replyTo === undefined ? {} : { replyTo: options.replyTo }),
    };
    this.messages.set(id, message);
    await this.redeliver(id);
    return id;
  }

  async clickButton(messageId: string, buttonId: string, options: Injection = {}) {
    const sent = this.published.find(m => m.messageId === messageId);
    if (!sent || !this.ready || !this.sink) return;
    await this.sink.action({
      id: `${this.id}:action:${++this.serial}`, channel: this.id, account: options.account ?? "bot",
      conversation: sent.message.conversation, senderId: options.senderId ?? "owner",
      at: new Date().toISOString(), messageId, buttonId,
    });
  }
  async replyNumber(messageId: string, number: number) {
    const button = this.published.find(item => item.messageId === messageId)?.message.buttons?.[number - 1];
    if (button) await this.clickButton(messageId, button.id);
  }

  private result(): SendResult | undefined {
    if (!this.ready) return { ok: false, reason: "network", detail: "假平台已断开" };
    const fault = this.failures.shift();
    if (!fault) return;
    if (fault === "timeout") return { ok: false, reason: "unknown", detail: "假平台未返回响应" };
    return { ok: false, reason: fault, detail: `假平台模拟 ${fault}`, ...(fault === "rate-limited" ? { retryAfterMs: 25 } : {}) };
  }

  async send(message: OutboundMessage, caps: ChannelAdapter["capabilities"]): Promise<SendResult> {
    const key = JSON.stringify([message.conversation, message.key]);
    const previous = this.keys.get(key);
    if (caps.idempotentSend && previous) return { ok: true, messageIds: previous };
    const failure = this.result();
    if (failure) return failure;
    const chunks = [];
    for (let index = 0; index < message.text.length; index += caps.maxTextLength) chunks.push(message.text.slice(index, index + caps.maxTextLength));
    const messages = (chunks.length ? chunks : [""]).map((text, i) => ({
      messageId: `sent-${++this.serial}`, message: { ...structuredClone(message), text, ...(i ? { attachments: undefined, buttons: undefined } : {}) },
    }));
    const ids = messages.map(item => item.messageId);
    this.published.push(...messages);
    if (caps.idempotentSend) this.keys.set(key, ids);
    return { ok: true, messageIds: ids };
  }

  async edit(conversation: string, messageId: string, message: OutboundMessage): Promise<SendResult> {
    const failure = this.result();
    if (failure) return failure;
    if (!this.published.some(item => item.messageId === messageId && item.message.conversation === conversation)) {
      return { ok: false, reason: "unsupported", detail: "找不到要改的消息" };
    }
    this.changes.push({ messageId, message: structuredClone(message) });
    return { ok: true, messageIds: [messageId] };
  }
}

export class FakeAdapter implements ChannelAdapter {
  readonly id: ChannelAdapter["id"];
  readonly capabilities: ChannelAdapter["capabilities"];
  readonly platform: FakePlatform;
  private sink?: ChannelSink;
  constructor(platform: FakePlatform, overrides: Partial<ChannelAdapter["capabilities"]> = {}) {
    this.platform = platform;
    this.id = platform.id;
    this.capabilities = { ...capabilities, ...overrides };
  }
  async start(sink: ChannelSink) { this.sink = sink; await this.platform.attach(sink); }
  async stop() { this.platform.detach(this.sink); this.sink = undefined; }
  send(m: OutboundMessage) { return this.platform.send(m, this.capabilities); }
  edit(conversation: string, id: string, m: OutboundMessage) { return this.platform.edit(conversation, id, m); }
  async typing(conversation: string) { this.platform.typings.push(conversation); }
}

export async function createFakeHarness({ dataDir }: { dataDir: string }): Promise<ConformanceHarness> {
  const platform = new FakePlatform(dataDir);
  let adapter = new FakeAdapter(platform);
  return {
    adapter, platform,
    async restart() { await adapter.stop(); adapter = new FakeAdapter(platform); return adapter; },
    stop: () => adapter.stop(),
  };
}

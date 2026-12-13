import type { TestContext } from "node:test";
import type { ChannelAdapter, OutboundMessage, SendResult } from "@pa-imgateway/core";

export type FailureKind = Extract<SendResult, { ok: false }>["reason"] | "timeout";
export interface Injection { account?: string; conversation?: string; senderId?: string; senderName?: string; mentionedBot?: boolean; replyTo?: string }
export interface SentItem { messageId: string; message: OutboundMessage }
export interface FakePlatformDriver {
  injectText?(text: string, options?: Injection): Promise<string>;
  injectImage?(options?: Injection): Promise<string>;
  injectVoice?(options?: Injection): Promise<string>;
  injectFile?(options?: Injection): Promise<string>;
  injectGroupText?(text: string, options?: Injection): Promise<string>;
  redeliver?(id: string): Promise<void>;
  clickButton?(messageId: string, buttonId: string): Promise<void>;
  replyNumber?(messageId: string, number: number): Promise<void>;
  sent?(): SentItem[] | Promise<SentItem[]>;
  edits?(): SentItem[] | Promise<SentItem[]>;
  failNext?(kind: FailureKind): void | Promise<void>;
  disconnect?(): void | Promise<void>;
  reconnect?(): void | Promise<void>;
  acks?(): string[] | Promise<string[]>;
  connections?(): number | Promise<number>;
  timers?(): number | Promise<number>;
}
export interface ConformanceHarness {
  adapter: ChannelAdapter;
  restart(): Promise<ChannelAdapter>;
  platform: FakePlatformDriver;
  stop(): void | Promise<void>;
}
export type CreateHarness = (ctx: { t: TestContext; dataDir: string }) => Promise<ConformanceHarness>;
export interface ConformanceOptions { timeoutMs?: number; failures?: FailureKind[]; ack?: "after-sink" | "durable-spool" }

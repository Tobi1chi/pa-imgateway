export interface ExternalEvent {
  id: string;
  source: string;
  kind: string;
  occurredAt: string;
  asked: boolean;
  summary: string;
  refs: string[];
  trust: "system" | "external";
  topic?: string;
  data?: Record<string, unknown>;
}
export interface UserMessage {
  id: string; channel: string; conversation: string; at: string;
  text: string; attachments: Attachment[]; replyToKey?: string;
  topic?: string;
}
export interface UserDelivery {
  key: string; text: string; buttons?: Button[]; topic?: string;
  urgent: boolean; preferChannel?: string; attachments?: Attachment[]; inReplyTo?: string;
}
export interface UserRecipient {
  id?: string; priority?: number;
  deliver(d: UserDelivery): Promise<{ delivered: boolean; channel?: string; reason?: string }>;
}
type ImSendRecord = { key: string; buttons?: Button[]; topic?: string; duplicate: boolean } | { error: string };
export interface PaAgentmsg {
  publish(event: ExternalEvent): Promise<{ accepted: boolean; duplicate: boolean }>;
  userMessage(m: UserMessage): Promise<{ accepted: boolean; duplicate: boolean }>;
  userAction(a: InboundAction): Promise<{ accepted: boolean; duplicate: boolean }>;
  setUserRecipient(r: UserRecipient): () => void;
  imSend?(m: { session: string; text: string; options?: string[]; topic?: string }): ImSendRecord | Promise<ImSendRecord>;
}
export interface PaImGateway<Image = { type: "image" }> {
  register(a: ChannelAdapter): () => void;
  unavailable(id: string, detail: string): () => void;
  status(): ChannelStatus[];
  deliver: UserRecipient["deliver"];
  toContentParts(attachments: Attachment[]): Promise<Array<TextPart | Image>>;
}
export type KnownChannelId = "feishu" | "weixin" | "telegram" | "wecom";
export type ChannelId = KnownChannelId | (string & {});

export interface ChannelAdapter {
  id: ChannelId;
  capabilities: {
    markdown: boolean; buttons: boolean; edit: boolean; typing: boolean; threads: boolean;
    inbound: Array<"text" | "image" | "voice" | "file">;
    outbound: Array<"text" | "image" | "voice" | "file">;
    maxTextLength: number;
    proactive: { mode: "always" | "window" | "unknown"; windowHours?: number };
    idempotentSend?: boolean; editNeedsPartial?: boolean;
  };
  start(sink: ChannelSink): Promise<void>;
  stop(): Promise<void>;
  send(m: OutboundMessage): Promise<SendResult>;
  edit?(conversation: string, messageId: string, m: OutboundMessage): Promise<SendResult>;
  typing?(conversation: string): Promise<void>;
}
export interface ChannelSink {
  message(m: InboundMessage): Promise<void>;
  action(a: InboundAction): Promise<void>;
  state(s: { status: "connected" | "reconnecting" | "needs-login" | "failed"; detail?: string }): void;
}
export interface Attachment { kind: "image" | "voice" | "file"; path: string; mime: string; name?: string; transcript?: string; }
export interface Button { id: string; label: string; style?: "primary" | "danger" | "default"; }
export interface InboundMessage {
  id: string;
  channel: string; account: string; conversation: string; isGroup: boolean;
  sender: { id: string; name?: string }; at: string;
  text: string; attachments: Attachment[]; replyTo?: string; mentionedBot?: boolean;
  threadId?: string;
}
export interface InboundAction {
  id: string; channel: string; account: string; conversation: string; senderId: string;
  at: string; messageId: string; buttonId: string; key?: string;
}
export interface OutboundMessage {
  key: string; conversation: string; text: string; buttons?: Button[]; replyTo?: string; attachments?: Attachment[];
  topic?: string; inThread?: boolean; partial?: boolean;
  presentation?: { kind: "reply" | "notice" | "approval"; title?: string; tone?: "neutral" | "info" | "success" | "warning" | "danger" };
}
export type SendResult =
  | { ok: true; messageIds: string[] }
  | { ok: false; reason: "window-closed" | "rate-limited" | "auth" | "network" | "unsupported" | "unknown"; retryAfterMs?: number; detail: string };

export interface ChannelStatus {
  id: string;
  state: "connected" | "reconnecting" | "needs-login" | "failed" | "starting" | "stopped" | "unavailable";
  detail?: string;
  since: number;
  lastInboundAt?: number;
  lastOutboundAt?: number;
  bound: boolean;
  pending: number;
  uncertain: number;
  failed?: number;
  lastFailure?: string;
  windowOpen?: boolean;
}
export interface MainSession {
  followup(m: UserMessage): Promise<void>;
  hasMessage?(id: string): Promise<boolean>;
}
export interface Transcriber { transcribe(a: Attachment): Promise<string | undefined> }
export interface TextPart { type: "text"; text: string }
export type DeepPartial<T> = T extends readonly unknown[] ? T : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;
export interface HostConfig {
  mainSessionId: string;
  pairing: { ttlMs: number; replyCooldownMs: number; codeLength: number };
  group: "mention-only" | "all" | "off";
  approval: { timeoutMs: number; style: "detail" | "compact"; showArguments: boolean; allowRevise: boolean };
  topics: "quote" | "thread" | "off";
  delivery: {
    order: ["preferred", "recent"]; channelOrder?: string[];
    retryBaseMs: number; retryMaxMs: number; switchAfterMs: number; sendTimeoutMs: number;
    minUploadBytesPerSecond: number; attachmentWaitMs: number; unsupportedMaxAttempts: number; orderHoldMs: number;
    onUnknown: "hold" | "switch"; target: "dm" | Record<string, string>;
  };
  voice: { transcribeTimeoutMs: number };
  typing: boolean;
  retention: { inboundBodyDays: number; inboundIdDays: number; outboundDays: number };
}
export interface Binding { channel: string; account: string; senderId: string; name?: string }
export interface PendingPair extends Binding { code: string; expiresAt: number; conversation: string }
export type PairResult = ({ ok: true } & Binding) | { ok: false; reason: "not-found" | "expired" };
export type ApprovalOutcome = "allowed-once" | "rejected" | "cancelled" | "unavailable";
export interface ApprovalRequest {
  id?: string; toolName: string; title?: string; reason?: string; fileName?: string; detail?: string; signal?: AbortSignal; timeoutMs?: number;
}
export interface ChannelHostOptions {
  dataDir: string;
  config?: DeepPartial<HostConfig>;
  main: MainSession;
  agentmsg?: () => PaAgentmsg | undefined;
  ready?: () => boolean;
  transcriber?: () => Transcriber | undefined;
  now?: () => number;
  log?: (level: "info" | "warn" | "error", msg: string) => void;
}
export interface ChannelHost {
  register(a: ChannelAdapter): () => void;
  unavailable(id: string, detail: string): () => void;
  status(): ChannelStatus[];
  recipient: UserRecipient;
  deliver: UserRecipient["deliver"];
  requestApproval(r: ApprovalRequest): Promise<ApprovalOutcome>;
  pairing: {
    list(): PendingPair[];
    confirm(code: string): PairResult;
    bindings(): Binding[];
    unbind(channel: string, account: string, senderId: string): boolean;
  };
  resolveImRoute(to?: string, inReplyTo?: string): ImRoute | { web: true } | { error: string };
  sendReply(d: Omit<UserDelivery, "urgent"> & ImRoute): ReturnType<UserRecipient["deliver"]>;
  startTyping(inReplyTo: string): () => void;
  reportTurnFailure(key: string, inReplyTo: string): Promise<void>;
  drain(options?: { timeoutMs?: number }): Promise<void>;
  stop(): Promise<void>;
}
import type { Destination } from "./store.ts";


type ImRoute = { preferChannel?: string; destination?: Destination; inReplyTo?: string };

export interface PaImGateway { register(a: ChannelAdapter): () => void; }
export interface ChannelAdapter {
  id: string;
  capabilities: {
    markdown: boolean; buttons: boolean; edit: boolean; typing: boolean; threads: boolean;
    inbound: Array<"text" | "image" | "voice" | "file">;
    outbound: Array<"text" | "image" | "voice" | "file">;
    maxTextLength: number;
    idempotentSend?: boolean;
    editNeedsPartial?: boolean;
    proactive: { mode: "always" | "window" | "unknown"; windowHours?: number };
  };
  start(sink: ChannelSink): Promise<void>;
  stop(): Promise<void>;
  send(m: OutboundMessage): Promise<SendResult>;
  edit?(conversation: string, messageId: string, m: OutboundMessage): Promise<SendResult>;
  typing?(conversation: string): Promise<void>;
}
export interface ChannelSink {
  message(m: InboundMessage): Promise<void>;  // resolve 之后才向平台确认收到 / 推进位置
  action(a: InboundAction): Promise<void>;    // 按钮点击
  state(s: { status: "connected" | "reconnecting" | "needs-login" | "failed"; detail?: string }): void;
}
export interface Attachment { kind: "image" | "voice" | "file"; path: string; mime: string; name?: string; transcript?: string; }
export interface Button { id: string; label: string; style?: "primary" | "danger" | "default"; }
export interface InboundMessage {
  id: string;              // "<channel>:<account>:<平台消息号>"，幂等
  channel: string; account: string; conversation: string; isGroup: boolean;
  sender: { id: string; name?: string }; at: string;
  text: string; attachments: Attachment[]; replyTo?: string; mentionedBot?: boolean;
  threadId?: string;
}
export interface InboundAction { id: string; channel: string; account: string; conversation: string; senderId: string; at: string; messageId: string; buttonId: string; }
export interface OutboundMessage { key: string; conversation: string; text: string; buttons?: Button[]; replyTo?: string; attachments?: Attachment[]; topic?: string; inThread?: boolean; presentation?: { kind: "reply" | "notice" | "approval"; title?: string; tone?: "neutral" | "info" | "success" | "warning" | "danger" }; partial?: boolean; }
export type SendResult =
  | { ok: true; messageIds: string[] }        // 太长会拆成多条
  | { ok: false; reason: "window-closed" | "rate-limited" | "auth" | "network" | "unsupported" | "unknown"; retryAfterMs?: number; detail: string };

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  domain?: "feishu" | "lark" | string;
  account?: string;
  render?: "auto" | "card" | "text";
  threads?: "quote" | "thread";
  typingEmoji?: string | false;
  card?: { style: "detail" | "compact" };
  urgent?: "off" | "app";
  maxDownloadBytes?: number;
  rateLimits?: { conversationQps?: number; appQps?: number };
}

export interface FeishuOptions {
  config: FeishuConfig;
  dataDir: string;
  log?: (level: "debug" | "info" | "warn" | "error", msg: string) => void;
  now?: () => number;
  timeouts?: { httpMs?: number; reconnectMs?: number; stallMs?: number };
}

export interface RenderedMessage {
  msg_type: "text" | "post" | "interactive";
  content: string;
}

export interface PaImGateway<Image = { type: "image" }> {
  register(a: ChannelAdapter): () => void;
  unavailable(id: string, detail: string): () => void;
  status(): ChannelStatus[];
  deliver(d: UserDelivery): Promise<{ delivered: boolean; channel?: string; reason?: string }>;
  toContentParts(attachments: Attachment[]): Promise<Array<TextPart | Image>>;
}

export interface ChannelAdapter {
  id: string;
  capabilities: {
    markdown: boolean;
    buttons: boolean;
    edit: boolean;
    typing: boolean;
    threads: boolean;
    inbound: Array<"text" | "image" | "voice" | "file">;
    outbound: Array<"text" | "image" | "voice" | "file">;
    maxTextLength: number;
    proactive: { mode: "always" | "window" | "unknown"; windowHours?: number };
    idempotentSend?: boolean;
    editNeedsPartial?: boolean;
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

export interface Attachment {
  kind: "image" | "voice" | "file";
  path: string;
  mime: string;
  name?: string;
  transcript?: string;
}

export interface Button {
  id: string;
  label: string;
  style?: "primary" | "danger" | "default";
}

export interface InboundMessage {
  id: string;
  channel: string;
  account: string;
  conversation: string;
  isGroup: boolean;
  sender: { id: string; name?: string };
  at: string;
  text: string;
  attachments: Attachment[];
  replyTo?: string;
  mentionedBot?: boolean;
  threadId?: string;
}

export interface InboundAction {
  id: string;
  channel: string;
  account: string;
  conversation: string;
  senderId: string;
  at: string;
  messageId: string;
  buttonId: string;
  key?: string;
}

export interface OutboundMessage {
  key: string;
  conversation: string;
  text: string;
  buttons?: Button[];
  replyTo?: string;
  attachments?: Attachment[];
  topic?: string;
  inThread?: boolean;
  partial?: boolean;
  presentation?: {
    kind: "reply" | "notice" | "approval";
    title?: string;
    tone?: "neutral" | "info" | "success" | "warning" | "danger";
  };
}

export type SendResult =
  | { ok: true; messageIds: string[] }
  | {
      ok: false;
      reason: "window-closed" | "rate-limited" | "auth" | "network" | "unsupported" | "unknown";
      retryAfterMs?: number;
      detail: string;
    };

export interface UserDelivery {
  key: string;
  text: string;
  buttons?: Button[];
  topic?: string;
  urgent: boolean;
  preferChannel?: string;
  attachments?: Attachment[];
  inReplyTo?: string;
}

export interface TextPart {
  type: "text";
  text: string;
}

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
  windowOpen?: boolean;
}

export interface TelegramConfig {
  token: string;
  apiRoot?: string;
  proxy?: string;
  richMessages?: "auto" | "always" | "off";
  pollTimeoutSeconds?: number;
  requestTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxRateLimitWaitSeconds?: number;
  editIntervalMs?: number;
  mediaGroupDelayMs?: number;
}

export interface TelegramAdapterOptions {
  config: TelegramConfig;
  stateDir: string;
  logger?: { info(m: string): void; warn(m: string): void; error(m: string): void };
  env?: Record<string, string | undefined>;
}

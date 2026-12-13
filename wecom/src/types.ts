export interface ChannelAdapter {
  id: string;
  capabilities: {
    markdown: boolean; buttons: boolean; edit: boolean; typing: boolean; threads: boolean;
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
  partial?: boolean;
  key: string; conversation: string; text: string; buttons?: Button[]; replyTo?: string; attachments?: Attachment[];
  topic?: string; inThread?: boolean;
  presentation?: { kind: "reply" | "notice" | "approval"; title?: string; tone?: "neutral" | "info" | "success" | "warning" | "danger" };
}
export type SendResult =
  | { ok: true; messageIds: string[] }
  | { ok: false; reason: "window-closed" | "rate-limited" | "auth" | "network" | "unsupported" | "unknown"; retryAfterMs?: number; detail: string };


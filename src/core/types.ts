import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

// Gateway contract, copied from @pa-imgateway/core so the adapter has no build-time dependency on it.

export interface PaImGateway {
  register(a: ChannelAdapter): () => void;
  unavailable(id: string, detail: string): () => void;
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

export type ChannelState = { status: "connected" | "reconnecting" | "needs-login" | "failed"; detail?: string };

export interface ChannelSink {
  message(m: InboundMessage): Promise<void>;
  action(a: InboundAction): Promise<void>;
  state(s: ChannelState): void;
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
  incomingCall?: { expiresAt: number; tone?: "urgent" | "gentle"; opener?: string; questions?: string[] };
  presentation?: {
    kind: "reply" | "notice" | "approval";
    title?: string;
    tone?: "neutral" | "info" | "success" | "warning" | "danger";
  };
}

export interface CallOffer {
  tone?: "urgent" | "gentle";
  opener?: string;
  questions?: string[];
  key: string;
  text: string;
  expiresAt: number;
  remoteOnly?: boolean;
  accept(remote: boolean): string | undefined;
  decline(): void;
}

export type SendResult =
  | { ok: true; messageIds: string[] }
  | {
      ok: false;
      reason: "window-closed" | "rate-limited" | "auth" | "network" | "unsupported" | "unknown";
      retryAfterMs?: number;
      detail: string;
    };

// The slice of @deepseek-ai/dsh-host-webserver's WebServer this adapter uses.

export interface WebRoute {
  kind: "exact" | "prefix";
  path: string;
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}

export interface WebUpgradeRoute {
  path: string;
  handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>;
}

export interface WebServerLike {
  register(route: WebRoute): () => void;
  registerUpgrade(route: WebUpgradeRoute): () => void;
}

export interface Logger {
  info(m: string): void;
  warn(m: string): void;
  error(m: string): void;
}

export interface AppConfig {
  /** https base URL the phone uses, e.g. the tailscale serve name. Only used for QR codes and absolute avatar URLs. */
  publicUrl?: string;
  agentName?: string;
  /** Square PNG/GIF/JPEG shown as the agent avatar. Defaults to pa-ui's `avatars/idle` under the PA data dir. */
  avatarPath?: string;
  maxUploadBytes?: number;
  ackTimeoutMs?: number;
  helloTimeoutMs?: number;
  pingAfterMs?: number;
  deadAfterMs?: number;
  pairTtlMs?: number;
  fileRetentionDays?: number;
}

export type Settings = Required<Omit<AppConfig, "publicUrl" | "avatarPath">> & Pick<AppConfig, "publicUrl" | "avatarPath">;

export interface Device {
  id: string;
  name: string;
  platform: "android" | "ios";
  created: number;
  lastSeen: number | null;
  seq: number;
  acked: number;
}

export interface Binder {
  /** Make the device the owner in the gateway, the way `pa-imgateway pair` would. Returns false if it could not. */
  bind(device: Pick<Device, "id" | "name">): boolean;
  unbind(deviceId: string): boolean;
}

export interface AppAdapterOptions {
  stateDir: string;
  webServer: WebServerLike;
  config?: AppConfig;
  binder?: Binder;
  logger?: Logger;
  now?: () => number;
  startVoiceCall?(): string | undefined;
  startRemoteVoiceCall?(): { url: string } | { error: "busy" | "unavailable" };
}

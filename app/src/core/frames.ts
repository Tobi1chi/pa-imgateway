import type { Button, OutboundMessage } from "./types.ts";

export const PROTOCOL_VERSION = 1;

export interface DeviceInfo { id: string; name: string; platform: "android" | "ios" }
export interface FrameAttachment { id: string; kind: "image" | "voice" | "file"; mime: string; name?: string }

export type ClientFrame =
  | { t: "hello"; v: number; token: string; device: DeviceInfo; lastSeq: number; client?: Json }
  | { t: "message"; clientId: string; text: string; attachments: FrameAttachment[]; replyTo?: string; topic?: string }
  | { t: "action"; clientId: string; key: string; buttonId: string }
  | { t: "ack"; seq: number }
  | { t: "ping" | "pong"; ts: number | string };

export type FrameError = { error: "bad-frame" | "version"; detail: string };

export interface HostAttachment { id: string; kind: "image" | "voice" | "file"; mime: string; name?: string; size?: number }

export type DurableFrame =
  | { t: "deliver"; key: string; text: string; kind: "reply" | "notice" | "briefing"; tier: number;
      buttons?: Button[]; attachments?: HostAttachment[]; replyTo?: string; topic?: string; at: string; callExpiresAt?: string; callTone?: "urgent" | "gentle";
      opener?: string; questions?: string[] }
  | { t: "approval"; key: string; title: string; body: string; buttons: Button[]; expiresAt?: string; at: string }
  | { t: "approval-state"; key: string; state: ApprovalState };

export type ApprovalState = "approved" | "rejected" | "handled-elsewhere" | "expired";

const DEVICE_ID = /^[A-Za-z0-9._-]{1,128}$/;
const CLIENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const FILE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
export const MAX_TEXT = 100_000;
const MAX_ATTACHMENTS = 20;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number, min = 1): value is string =>
  typeof value === "string" && value.length >= min && value.length <= max;
const counter = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function parseDevice(value: unknown): DeviceInfo | undefined {
  if (!isObject(value) || typeof value.id !== "string" || !DEVICE_ID.test(value.id)) return;
  if (typeof value.name !== "string" || value.name.length > 100) return;
  if (value.platform !== "android" && value.platform !== "ios") return;
  // Strip control characters; device names show up in host listings and gateway bindings.
  const name = value.name.replace(/[\p{Cc}&&\p{ASCII}]/gv, "").trim() || (value.platform === "ios" ? "iPhone" : "Android 手机");
  return { id: value.id, name, platform: value.platform };
}

/** Validates one text frame from the phone. Unknown frame types and missing fields are bad frames. */
export function parseClientFrame(raw: string): ClientFrame | FrameError {
  const bad = (detail: string): FrameError => ({ error: "bad-frame", detail });
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return bad("不是 JSON");
  }
  if (!isObject(value) || typeof value.t !== "string") return bad("缺少 t");
  const optional = (field: string, max: number) => value[field] === undefined || text(value[field], max);
  switch (value.t) {
    case "hello": {
      if (typeof value.v !== "number") return bad("hello 缺少 v");
      if (value.v !== PROTOCOL_VERSION) return { error: "version", detail: `只支持协议版本 ${PROTOCOL_VERSION}` };
      const device = parseDevice(value.device);
      if (!text(value.token, 512) || !device || !counter(value.lastSeq)) return bad("hello 字段不全");
      return { t: "hello", v: value.v, token: value.token, device, lastSeq: value.lastSeq, ...(isObject(value.client) && {client: value.client}) };
    }
    case "message": {
      if (typeof value.clientId !== "string" || !CLIENT_ID.test(value.clientId)) return bad("message 缺少 clientId");
      if (!text(value.text, MAX_TEXT, 0)) return bad("message 的 text 不对");
      if (!optional("replyTo", 512) || !optional("topic", 512)) return bad("message 的 replyTo 或 topic 不对");
      const list = value.attachments ?? [];
      if (!Array.isArray(list) || list.length > MAX_ATTACHMENTS) return bad("attachments 不对");
      const attachments: FrameAttachment[] = [];
      for (const item of list) {
        if (!isObject(item) || typeof item.id !== "string" || !FILE_ID.test(item.id)) return bad("附件 id 不对");
        if (item.kind !== "image" && item.kind !== "voice" && item.kind !== "file") return bad("附件 kind 不对");
        if (typeof item.mime !== "string" || !MIME.test(item.mime)) return bad("附件 mime 不对");
        if (item.name !== undefined && !text(item.name, 255)) return bad("附件 name 不对");
        attachments.push({ id: item.id, kind: item.kind, mime: item.mime.toLowerCase(), ...(item.name ? { name: item.name } : {}) });
      }
      return {
        t: "message", clientId: value.clientId, text: value.text as string, attachments,
        ...(value.replyTo !== undefined ? { replyTo: value.replyTo as string } : {}),
        ...(value.topic !== undefined ? { topic: value.topic as string } : {}),
      };
    }
    case "action":
      if (typeof value.clientId !== "string" || !CLIENT_ID.test(value.clientId)) return bad("action 缺少 clientId");
      if (!text(value.key, 512) || !text(value.buttonId, 128)) return bad("action 缺少 key 或 buttonId");
      return { t: "action", clientId: value.clientId, key: value.key, buttonId: value.buttonId };
    case "ack":
      if (!counter(value.seq)) return bad("ack 的 seq 不对");
      return { t: "ack", seq: value.seq };
    case "ping":
    case "pong":
      if (!(typeof value.ts === "number" && Number.isFinite(value.ts)) && !text(value.ts, 64)) return bad(`${value.t} 缺少 ts`);
      return { t: value.t, ts: value.ts as number | string };
    default:
      return bad(`不认识的帧类型 ${value.t.slice(0, 32)}`);
  }
}

/** Splits on UTF-16 boundaries without breaking surrogate pairs; the parts join back to the input. */
export function splitText(input: string, max: number): string[] {
  if (input.length <= max) return [input];
  const parts: string[] = [];
  let rest = input;
  while (rest.length > max) {
    let cut = max;
    const newline = rest.lastIndexOf("\n", max - 1);
    if (newline >= max / 2) cut = newline + 1;
    else if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Notification tier per protocol.md: warnings and dangers ring, everything else is a quiet tap. */
export function tierOf(m: OutboundMessage): number {
  const tone = m.presentation?.tone;
  return tone === "danger" || tone === "warning" ? 3 : 2;
}

const RESULT_KEY = /^(approval:.+?):result:/;
const LATE_KEY = /^(approval:.+?):late$/;

/** The gateway reports an approval outcome as a follow-up message; recover which card it closes. */
export function approvalOutcome(m: OutboundMessage): { key: string; state: ApprovalState } | undefined {
  const late = LATE_KEY.exec(m.key);
  if (late) return { key: late[1], state: "expired" };
  const result = RESULT_KEY.exec(m.key);
  if (!result) return;
  const head = m.text.split("\n", 1)[0];
  const state: ApprovalState = /没回|已超时|过期/.test(head) ? "expired"
    : /已同意/.test(head) ? "approved"
    : /没同意|已拒绝/.test(head) ? "rejected"
    : "handled-elsewhere";
  return { key: result[1], state };
}

/** Maps a decision button to a card state. Gateway button ids carry an 8-character token prefix. */
export function stateForButton(buttonId: string): ApprovalState | undefined {
  const id = buttonId.replace(/^[A-Za-z0-9_-]{8}\./, "");
  if (id === "allow") return "approved";
  if (id === "reject" || id === "revise") return "rejected";
}

export function approvalFrame(m: OutboundMessage, at: string): DurableFrame {
  const [first, ...rest] = m.text.split("\n\n");
  const title = m.presentation?.title?.trim() || first || "需要你确认";
  const body = (m.presentation?.title && first?.trim() !== title ? m.text : rest.join("\n\n")).trim();
  return { t: "approval", key: m.key, title, body, buttons: m.buttons ?? [], at };
}

export function deliverFrames(m: OutboundMessage, attachments: HostAttachment[], maxTextLength: number, at: string): DurableFrame[] {
  const kind = m.presentation?.kind === "reply" ? "reply" : "notice";
  const tier = m.incomingCall ? 4 : tierOf(m);
  return splitText(m.text, maxTextLength).map((part, index) => ({
    t: "deliver", key: index ? `${m.key}#${index + 1}` : m.key, text: part, kind, tier,
    ...(m.incomingCall ? {
      callExpiresAt: new Date(m.incomingCall.expiresAt).toISOString(),
      callTone: m.incomingCall.tone ?? "gentle",
      opener: m.incomingCall.opener,
      questions: m.incomingCall.questions,
    } : {}),
    ...(index === 0 && m.buttons?.length ? { buttons: m.buttons } : {}),
    ...(index === 0 && attachments.length ? { attachments } : {}),
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.topic !== undefined ? { topic: m.topic } : {}),
    at,
  }));
}

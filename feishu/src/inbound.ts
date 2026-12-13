import { createHash } from "node:crypto";
import type { Attachment, InboundAction, InboundMessage } from "./types.ts";

export const str = (value: unknown): string => typeof value === "string" ? value : "";
export const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export interface Resource {
  key: string;
  kind: Attachment["kind"];
  name?: string;
}

export interface Incoming {
  platformId: string;
  message: InboundMessage;
  content: string;
  type: string;
  mentions: Array<{ key: string; name: string; openId: string }>;
}

const legacyMediaLabels = new Map([["image", "[图片]"], ["file", "[文件]"], ["audio", "[语音]"], ["media", "[视频]"]]);

export function restorePreparedMessage(incoming: Incoming, message: InboundMessage): InboundMessage {
  const label = legacyMediaLabels.get(incoming.type);
  if (!label) return message;
  if (message.text === label) return { ...message, text: "" };
  if (message.text.startsWith(label + "\n")) return { ...message, text: message.text.slice(label.length + 1) };
  return message;
}

function date(value: unknown, now: number): string {
  let time = Number(value || now);
  if (time > 0 && time < 100_000_000_000) time *= 1000;
  const at = new Date(time);
  return Number.isFinite(at.valueOf()) ? at.toISOString() : new Date(now).toISOString();
}

export function incomingMessage(event: unknown, account: string, now: number): Incoming | undefined {
  const { message: rawMessage, sender: rawSender } = obj(event);
  const m = obj(rawMessage);
  const sender = obj(rawSender);
  if (sender.sender_type !== "user") return;
  const id = str(obj(sender.sender_id).open_id);
  const platformId = str(m.message_id);
  const conversation = str(m.chat_id);
  if (!id || !platformId || !conversation) return;
  const replyTo = str(m.parent_id) || str(m.root_id);
  const threadId = str(m.thread_id);
  return {
    platformId,
    message: {
      id: `feishu:${account}:${platformId}`, channel: "feishu", account, conversation,
      isGroup: m.chat_type !== "p2p", sender: { id, ...(str(sender.name) && { name: str(sender.name) }) },
      at: date(m.create_time, now), text: "", attachments: [],
      ...(replyTo && { replyTo }), ...(threadId && { threadId }),
    },
    content: str(m.content) || JSON.stringify(obj(m.content)),
    type: str(m.message_type) || str(m.msg_type),
    mentions: list(m.mentions).map(obj).map(item => ({
      key: str(item.key), name: str(item.name), openId: str(obj(item.id).open_id) || str(item.open_id),
    })),
  };
}

export function incomingAction(raw: unknown, account: string, now: number): InboundAction | undefined {
  const event = obj(raw);
  const operator = obj(event.operator);
  const context = obj(event.context);
  const value = obj(obj(event.action).value);
  if (value.pa !== 1 || !str(value.b)) return;
  const buttonId = str(value.b);
  const senderId = str(operator.open_id) || str(obj(operator.operator_id).open_id) || str(event.open_id);
  const messageId = str(context.open_message_id) || str(event.open_message_id);
  const conversation = str(context.open_chat_id) || str(event.open_chat_id);
  if (!senderId || !messageId || !conversation) return;
  const created = event.create_time || event.timestamp;
  // The legacy callback token identifies the click. Persist only its digest.
  const stable = str(event.event_id) || str(event.uuid) ||
    createHash("sha256").update(JSON.stringify(str(event.token) ||
      [senderId, messageId, conversation, buttonId, created ?? null])).digest("hex").slice(0, 40);
  return {
    id: `feishu:${account}:${stable}`, channel: "feishu", account, conversation, senderId,
    at: date(created, now), messageId, buttonId,
  };
}

function parse(content: string): Record<string, unknown> {
  try {
    return obj(JSON.parse(content));
  } catch {
    return {};
  }
}

// Feishu locale/element mapping adapted from @larksuite/channel 0.7.1 (MIT), see NOTICE.
function richText(raw: Record<string, unknown>, resources: Resource[]): string {
  const locales = [raw.zh_cn, raw.en_us, raw.ja_jp, ...Object.values(raw)].map(obj);
  const body = raw.content || raw.content_v2 ? raw : locales.find(value => value.content || value.content_v2) ?? {};
  const lines = list(body.content_v2 ?? body.content).map(paragraph => list(paragraph).map(obj).map(element => {
    const text = str(element.text);
    const key = str(element.image_key);
    switch (element.tag) {
      case "img":
        if (key) resources.push({ kind: "image", key });
        return "[图片]";
      case "media": {
        const file = str(element.file_key);
        if (file) resources.push({ kind: "file", key: file });
        return "[视频]";
      }
      case "a":
        return `[${text || str(element.href)}](${str(element.href)})`;
      case "at":
        return str(element.user_id) || text || "@用户";
      case "code_block":
        return `\n\n\`\`\`${str(element.language)}\n${text}\n\`\`\`\n\n`;
      case "hr":
        return "\n---\n";
      default: {
        const styles = list(element.style);
        let output = text;
        if (styles.includes("bold")) output = `**${output}**`;
        if (styles.includes("italic")) output = `*${output}*`;
        if (styles.includes("lineThrough")) output = `~~${output}~~`;
        return output;
      }
    }
  }).join(""));
  for (const file of list(raw.files).map(obj)) {
    const key = str(file.file_key);
    const name = str(file.file_name);
    if (key && file.is_folder !== true) resources.push({ kind: "file", key, name });
    lines.push(name ? `[附件：${name}]` : "[附件]");
  }
  const title = str(body.title);
  return [...(title ? [`**${title}**`] : []), ...lines].filter(Boolean).join("\n\n") || "[富文本]";
}

function cardText(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(cardText);
  if (typeof value === "string") return value ? [value] : [];
  if (!value || typeof value !== "object") return [];
  const item = obj(value);
  return ["title", "header", "text", "content", "elements", "body", "columns", "fields"]
    .flatMap(key => cardText(item[key]));
}

function replaceMentions(text: string, mentions: Incoming["mentions"], botId?: string, post = false): string {
  const lookup = new Map<string, Incoming["mentions"][number]>();
  for (const mention of mentions) {
    if (mention.key) lookup.set(mention.key, mention);
    if (post && mention.openId) lookup.set(mention.openId, mention);
  }
  if (!lookup.size) return text;
  const keys = [...lookup.keys()].sort((a, b) => b.length - a.length)
    .map(key => key.replace(/[.*+?^{}()|[\]\\$]/g, "\\$&"));
  const token = new RegExp(`(?:${keys.join("|")})(?![\\w])`, "g");
  const leading = token.exec(text);
  if (botId && leading && !text.slice(0, leading.index).trim() && lookup.get(leading[0])?.openId === botId) {
    text = text.slice(leading.index + leading[0].length).replace(/^[\s：:，,]+/, "");
  }
  return text.replace(token, key => `@${lookup.get(key)?.name || "用户"}`);
}

const placeholders: Record<string, string> = {
  sticker: "[表情包]", location: "[位置]", share_chat: "[群名片]", share_user: "[用户名片]",
  merge_forward: "[合并转发]", system: "[系统消息]", calendar: "[日历邀请]",
};

export function normalize({ message, type, content, mentions }: Incoming, botId?: string):
  { message: InboundMessage; resources: Resource[] } {
  const raw = parse(content);
  const resources: Resource[] = [];
  let text: string;
  switch (type) {
    case "text": text = str(raw.text); break;
    case "post": text = richText(raw, resources); break;
    case "interactive": text = cardText(raw).join("\n") || "[卡片]"; break;
    case "image":
    case "file":
    case "audio":
    case "media": {
      const key = str(raw[type === "image" ? "image_key" : "file_key"]);
      text = "";
      const kind = type === "audio" ? "voice" : type === "media" ? "file" : type;
      const name = str(raw.file_name) || (type === "media" ? "视频.mp4" : undefined);
      if (key) resources.push({ kind, key, name });
      break;
    }
    default: text = placeholders[type] ?? "[暂不支持的消息]"; break;
  }

  const mentionedBot = !!botId && mentions.some(mention => mention.openId === botId);
  return { message: { ...message, text: replaceMentions(text, mentions, botId, type === "post"), mentionedBot }, resources };
}

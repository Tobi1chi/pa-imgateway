import { fail as invariantFailure } from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { MediaFields, MessageItem, WireMessage } from "./api.ts";
import { downloadFailure, receiveMedia } from "./cdn.ts";
import type { WeixinConfig } from "./config.ts";
import type { InboundAction, InboundMessage } from "./contract.ts";
import { activeChoices, type Outbox, type State } from "./state.ts";

export function messageKey(message: WireMessage): string {
  if (message.message_id) return message.message_id;
  if (message.seq) return "seq:" + message.seq;
  if (message.client_id) return "client:" + message.client_id;
  const content = JSON.stringify([message.from_user_id, message.group_id, message.message_type, message.item_list]);
  return "hash:" + createHash("sha256").update(content).digest("hex") + ":" + (message.create_time_ms ?? "");
}

export function conversationOf(message: WireMessage): string {
  return message.group_id ? "group:" + message.group_id : message.from_user_id ?? "";
}

const mediaTypes = {
  2: ["image", "image_item", "图片"],
  3: ["voice", "voice_item", "语音"],
  4: ["file", "file_item", "文件"],
  5: ["video", "video_item", "视频"],
} as const;

function findQuote(records: Outbox[], refId: string | undefined) {
  for (const record of records) {
    const index = record.parts.findIndex((entry) => entry.visibleAt !== undefined && (entry.id === refId || entry.clientId === refId));
    if (index >= 0 && refId) return { record, index, part: record.parts[index] };
  }
}

export async function translate(message: WireMessage, key: string, options: {
  account: string; state: State; dir: string; config: WeixinConfig; now: number; receivedAt: number; signal: AbortSignal;
}): Promise<{ message: InboundMessage } | { action: InboundAction & { key: string } }> {
  const { account, state, dir, config, now, signal, receivedAt } = options;
  const conversation = conversationOf(message);
  const senderId = message.from_user_id ?? "";
  const date = new Date(message.create_time_ms ?? receivedAt);
  const at = Number.isFinite(date.getTime()) ? date.toISOString() : new Date(receivedAt).toISOString();
  const common = { id: `weixin:${account}:${key}`, channel: "weixin", account, conversation, at };
  const items = message.item_list ?? [];
  const ref = items.find((item) => item.ref_msg)?.ref_msg;
  const refId = ref?.svr_id || ref?.message_item?.msg_id;
  const pureText = items.length === 1 && items[0]?.type === 1 && typeof items[0].text_item?.text === "string";
  const records = pureText || refId ? state.outboxFor(account, conversation, !!refId) : [];
  const quote = findQuote(records, refId);
  const replyTo = quote?.part.id ?? refId;

  if (pureText && !message.group_id && senderId) {
    const plain = (items[0].text_item ?? invariantFailure("Expected items")).text ?? invariantFailure("Expected items");
    const numeric = /^(?:(?:回复|选)\s*)?(\d+)\s*[.、．]?$/
      .exec(plain.trim().replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xff10)));
    const eligible = (quote ? [quote.record] : refId ? [] : records).flatMap((record) => {
      const choices = activeChoices(record, now, config.choiceTtlMs);
      return choices.map((choice) => ({ choice, record }));
    });
    const number = numeric ? Number(numeric[1]) : undefined;
    let candidates = eligible.filter(({ choice }) => choice.number === number);
    if (!candidates.length && quote && number) {
      candidates = eligible.filter(({ choice, record }) => record.choices[number - 1] === choice);
    }
    if (!candidates.length) candidates = eligible.filter(({ choice }) => choice.label.trim() === plain.trim());
    if (candidates.length === 1) {
      const { choice, record } = candidates[0];
      const part = record.parts[choice.part];
      return {
        action: { ...common, senderId, messageId: part.id ?? part.clientId, buttonId: choice.id, key: record.key },
      };
    }
  }

  const textLines = items.filter((item) => item.type === 1).map((item) => item.text_item?.text ?? "");
  const attachments: InboundMessage["attachments"] = [];
  for (const item of items) {
    const type = mediaTypes[item.type as keyof typeof mediaTypes];
    if (!type) continue;
    const [kind, field, label] = type;
    const fields: MediaFields = item[field] ?? {};
    try {
      attachments.push(await receiveMedia(fields, kind, resolve(dir, "media", at.slice(0, 10)), config, signal));
    } catch (error) {
      signal.throwIfAborted();
      textLines.push(kind === "voice" && fields.text ? fields.text : `[${label}没能下载：${downloadFailure(error)}]`);
    }
  }
  const quoted = itemText(ref?.message_item) || quote?.part.text || ref?.title;
  if (quoted) textLines.unshift([...quoted].slice(0, 500).join("").split("\n").map((line) => "> " + line).join("\n"), "");
  return {
    message: {
      ...common, isGroup: !!message.group_id, sender: { id: senderId },
      text: textLines.join("\n"), attachments, ...(replyTo ? { replyTo } : {}),
    },
  };
}

function itemText(item?: MessageItem): string | undefined {
  return item?.text_item?.text || item?.voice_item?.text;
}

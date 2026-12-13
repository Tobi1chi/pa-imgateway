import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { BotFullInfo, CallbackQuery, Message, MessageEntity, RichBlock, RichText } from "@grammyjs/types";
import { ApiError, TransportError, type TelegramTransport } from "./transport.ts";
import type { Attachment, InboundAction, InboundMessage } from "./types.ts";
import { safeFilename } from "./util.ts";

const maxDownload = 20 * 1024 * 1024;
const serviceFields = [
  "new_chat_members", "left_chat_member", "new_chat_title", "new_chat_photo", "delete_chat_photo",
  "group_chat_created", "supergroup_chat_created", "channel_chat_created", "message_auto_delete_timer_changed",
  "migrate_to_chat_id", "migrate_from_chat_id", "pinned_message", "forum_topic_created", "forum_topic_edited",
  "forum_topic_closed", "forum_topic_reopened", "general_forum_topic_hidden", "general_forum_topic_unhidden",
  "video_chat_scheduled", "video_chat_started", "video_chat_ended", "video_chat_participants_invited",
  "web_app_data", "write_access_allowed", "users_shared", "chat_shared", "connected_website",
  "proximity_alert_triggered", "boost_added", "chat_background_set", "giveaway_created", "giveaway_completed",
  "successful_payment", "refunded_payment", "passport_data", "checklist_tasks_done", "checklist_tasks_added",
  "community_chat_added", "community_chat_joined", "community_chat_removed", "managed_bot_created",
  "poll_option_added", "poll_option_deleted", "chat_owner_left", "chat_owner_changed", "suggested_post_approved",
  "suggested_post_approval_failed", "suggested_post_declined", "suggested_post_paid", "suggested_post_refunded",
  "direct_message_price_changed", "paid_message_price_changed", "paid_messages_waived", "ton_wallet_transfer",
] as const;

export function userMessage(message: Message, bot: BotFullInfo) {
  return (message.sender_chat || (message.from && !message.from.is_bot && message.from.id !== bot.id))
    && !serviceFields.some(field => field in message);
}

function addressing(message: Pick<Message, "chat" | "is_topic_message" | "message_thread_id">) {
  const threadId = message.is_topic_message && message.message_thread_id ? String(message.message_thread_id) : undefined;
  return { conversation: threadId ? `${message.chat.id}:${threadId}` : String(message.chat.id), threadId };
}

function person(user: { first_name: string; last_name?: string; username?: string }): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || "未知用户";
}

function chatName(chat: Message["chat"]) {
  return chat.type === "private" ? person(chat) : chat.title || chat.username || String(chat.id);
}

function forwarded(origin: NonNullable<Message["forward_origin"]>) {
  switch (origin.type) {
    case "user": return person(origin.sender_user);
    case "hidden_user": return origin.sender_user_name;
    case "chat": return chatName(origin.sender_chat);
    case "channel": return chatName(origin.chat);
  }
}

function richText(text?: RichText): string {
  if (typeof text === "string") return text;
  if (Array.isArray(text)) return text.map(richText).join("");
  if (!text) return "";
  switch (text.type) {
    case "url": return richText(text.text) === text.url ? text.url : `${richText(text.text)} (${text.url})`;
    case "custom_emoji": return text.alternative_text;
    case "mathematical_expression": return text.expression;
    default: return "text" in text ? richText(text.text) : "";
  }
}

function richPlain(blocks: RichBlock[]): string {
  return blocks.map(block => {
    switch (block.type) {
      case "table": return block.cells.map(row => row.map(cell => richText(cell.text)).join(" | ")).join("\n");
      case "list": return block.items.map(item =>
        `${item.has_checkbox ? (item.is_checked ? "☑" : "☐") : item.label || "•"} ${richPlain(item.blocks)}`).join("\n");
      case "details": return [richText(block.summary), richPlain(block.blocks)].filter(Boolean).join("\n");
      case "blockquote":
      case "expandable_blockquote": return [richPlain(block.blocks), richText(block.credit)].filter(Boolean).join("\n");
      case "collage":
      case "slideshow": return [richPlain(block.blocks), richText(block.caption?.text)].filter(Boolean).join("\n");
      case "divider": return "────────";
      case "mathematical_expression": return block.expression;
      case "anchor": return "";
      case "map": return `[位置：${block.location.latitude}, ${block.location.longitude}]`;
      case "buttons": return "[按钮]";
      default:
        if ("text" in block) return richText(block.text);
        if ("caption" in block) return richText(block.caption?.text) || "[富消息附件]";
        return "[富消息内容]";
    }
  }).filter(Boolean).join("\n\n");
}

function hiddenLinks(text: string, entities: MessageEntity[] = []): string {
  let output = text;
  for (const entity of entities.filter(entity => entity.type === "text_link").sort((a, b) => b.offset - a.offset)) {
    const end = entity.offset + entity.length;
    output = `${output.slice(0, entity.offset)}[${output.slice(entity.offset, end)}](${entity.url})${output.slice(end)}`;
  }
  return output;
}

function mentioned(text: string, entities: MessageEntity[] | undefined, bot: BotFullInfo) {
  const username = bot.username?.toLowerCase();
  if (!username) return false;
  if (!entities) return [...text.matchAll(/(?:^|[^\p{L}\p{N}_])(?:\/\w+)?@(\w+)/gu)]
    .some(match => match[1].toLowerCase() === username);
  return entities.some(entity => {
    if (entity.type === "text_mention") return entity.user.id === bot.id;
    const part = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
    if (entity.type === "mention") return part === `@${username}`;
    if (entity.type === "bot_command") return part.endsWith(`@${username}`);
    return false;
  });
}

function description(message: Message): string {
  if (message.venue) return `[地点：${message.venue.title}，${message.venue.address}（${message.venue.location.latitude}, ${message.venue.location.longitude}）]`;
  if (message.location) return `[位置：${message.location.latitude}, ${message.location.longitude}]`;
  if (message.contact) return `[联系人：${person(message.contact)}，${message.contact.phone_number}]`;
  if (message.poll) return `[投票：${message.poll.question}\n${message.poll.options.map(option => `• ${option.text}`).join("\n")}]`;
  if (message.sticker) return `[贴纸${message.sticker.emoji ? `：${message.sticker.emoji}` : ""}]`;
  if (message.dice) return `[骰子：${message.dice.emoji} ${message.dice.value}]`;
  if (message.game) return `[游戏：${message.game.title}]`;
  if (message.checklist) return `[清单：${message.checklist.title}\n${message.checklist.tasks.map(task => `• ${task.text}`).join("\n")}]`;
  if (message.story) return "[动态]";
  if (message.paid_media) return "[付费媒体]";
  if (message.invoice) return `[账单：${message.invoice.title}]`;
  return "";
}

interface Media {
  kind: Attachment["kind"];
  mime: string;
  name: string;
  file: { file_id: string; file_size?: number };
}

function media(message: Message): Media | undefined {
  if (message.animation) return { kind: "file", file: message.animation,
    name: message.animation.file_name || "动画.mp4", mime: message.animation.mime_type || "video/mp4" };
  if (message.document) {
    const mime = message.document.mime_type || "application/octet-stream";
    return { kind: mime.toLowerCase().startsWith("image/") ? "image" : "file", file: message.document,
      name: message.document.file_name || "文件", mime };
  }
  const photos = message.photo || message.live_photo?.photo;
  if (photos?.length) {
    const file = photos.reduce((best, photo) => photo.width * photo.height >= best.width * best.height ? photo : best);
    return { kind: "image", file, name: "照片.jpg", mime: "image/jpeg" };
  }
  if (message.voice) return { kind: "voice", file: message.voice, name: "语音.ogg", mime: "audio/ogg" };
  if (message.audio) return { kind: "file", file: message.audio,
    name: message.audio.file_name || "音频", mime: message.audio.mime_type || "application/octet-stream" };
  if (message.video) return { kind: "file", file: message.video,
    name: message.video.file_name || "视频.mp4", mime: message.video.mime_type || "video/mp4" };
  if (message.video_note) return { kind: "file", file: message.video_note, name: "视频消息.mp4", mime: "video/mp4" };
}

export class Inbox {
  private readonly stateDir: string;
  private readonly transport: TelegramTransport;
  private readonly bot: BotFullInfo;
  private readonly failures = new Map<string, number>();

  constructor(stateDir: string, transport: TelegramTransport, bot: BotFullInfo) {
    this.stateDir = stateDir;
    this.transport = transport;
    this.bot = bot;
  }

  async translate(messages: Message[], signal: AbortSignal): Promise<InboundMessage> {
    const first = messages[0];
    const { conversation, threadId } = addressing(first);
    const sender = first.sender_chat
      ? { id: String(first.sender_chat.id), name: chatName(first.sender_chat) }
      : { id: String(first.from?.id ?? first.chat.id), name: first.from ? person(first.from) : undefined };
    const reply = first.reply_to_message;
    const isGroup = first.chat.type === "group" || first.chat.type === "supergroup";
    const parts: string[] = [];
    const attachments: Attachment[] = [];
    let mentionedBot = false;

    for (const message of messages) {
      signal.throwIfAborted();
      const content: string[] = [];
      const text = message.text ?? message.caption ?? "";
      const entities = message.text === undefined ? message.caption_entities : message.entities;
      if (message.forward_origin) content.push(`[转发自 ${forwarded(message.forward_origin)}]`);
      if (text) content.push(hiddenLinks(text, entities));
      if (message.rich_message) {
        const rich = richPlain(message.rich_message.blocks);
        content.push(rich || "[富消息]");
        mentionedBot ||= mentioned(rich, undefined, this.bot);
      }
      const extra = description(message);
      if (extra) content.push(extra);
      const file = media(message);
      if (file) {
        const download = await this.attachment(message, file, signal);
        if (typeof download === "string") content.push(download);
        else attachments.push(download);
      }
      if (!content.length && !file) content.push("[Telegram 消息]");
      if (content.length) parts.push(content.join("\n"));
      mentionedBot ||= mentioned(text, entities, this.bot)
        || (!message.reply_to_message?.sender_chat && message.reply_to_message?.from?.id === this.bot.id);
    }

    return {
      id: `telegram:${this.bot.id}:${first.chat.id}:${first.message_id}`,
      channel: "telegram",
      account: String(this.bot.id),
      conversation,
      isGroup,
      sender,
      at: new Date(first.date * 1000).toISOString(),
      text: parts.join("\n"),
      attachments,
      ...(reply && !(threadId && reply.forum_topic_created) ? { replyTo: String(reply.message_id) } : {}),
      ...(isGroup ? { mentionedBot } : {}),
      ...(threadId ? { threadId } : {}),
    };
  }

  private async attachment(message: Message, media: Media, signal: AbortSignal): Promise<Attachment | string> {
    const name = safeFilename(media.name, "附件");
    const directory = join(this.stateDir, "files", String(this.bot.id), String(message.chat.id), String(message.message_id));
    const path = join(directory, name);
    const miss = (reason: string) => `[附件「${name}」没能下载：${reason}]`;
    if ((media.file.file_size ?? 0) > maxDownload) return miss("超过 Telegram 的 20 MB 下载上限。");
    const result = { kind: media.kind, path, name, mime: media.mime } satisfies Attachment;
    if (this.failures.get(path) === 5) return miss("重试了 5 次，Telegram 仍未返回文件。");
    const temporary = join(directory, `.${randomUUID()}.part`);
    try {
      const existing = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (existing?.isFile()) return result;
      const file = await this.transport.call(signal, (api, request) => api.getFile({ file_id: media.file.file_id }, request));
      if ((file.file_size ?? 0) > maxDownload) return miss("超过 Telegram 的 20 MB 下载上限。");
      if (!file.file_path) return miss("Telegram 没有提供文件地址。");

      const files = join(this.stateDir, "files");
      await mkdir(files, { recursive: true, mode: 0o700 });
      await chmod(files, 0o700);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await this.transport.download(file.file_path, temporary, maxDownload, file.file_size ?? media.file.file_size, signal);
      signal.throwIfAborted();
      await rename(temporary, path);
      this.failures.delete(path);
      return result;
    } catch (error) {
      await unlink(temporary).catch(() => {});
      signal.throwIfAborted();
      if (error instanceof ApiError) {
        if (error.code === 401) throw error;
        if (error.fileTooLarge || error.code === 413) return miss("超过 Telegram 的 20 MB 下载上限。");
        if ([400, 403, 404, 410].includes(error.code)) return miss("Telegram 上的文件已取不到。");
      }
      if (error instanceof TransportError && error.beforeSend) throw error;
      // Count a transient failure only when the Bot API is still responding.
      await this.transport.call(signal, (api, request) => api.getMe(request));
      const attempts = (this.failures.get(path) ?? 0) + 1;
      this.failures.set(path, attempts);
      if (attempts === 5) return miss("重试了 5 次，仍然取不到文件。");
      throw new Error("附件暂时下不来，稍后再试。");
    }
  }

  completed(messages: Message[]) {
    for (const message of messages) {
      const file = media(message);
      if (!file) continue;
      const name = safeFilename(file.name, "附件");
      this.failures.delete(join(this.stateDir, "files", String(this.bot.id), String(message.chat.id),
        String(message.message_id), name));
    }
  }
}

export function translateAction(query: CallbackQuery, buttonId: string, bot: BotFullInfo): InboundAction | undefined {
  if (!query.message) return;
  return {
    id: `telegram:${bot.id}:cb:${query.id}`,
    channel: "telegram",
    account: String(bot.id),
    conversation: addressing(query.message).conversation,
    senderId: String(query.from.id),
    at: new Date().toISOString(),
    messageId: String(query.message.message_id),
    buttonId,
  };
}

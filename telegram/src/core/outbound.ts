import { fail as invariantFailure } from "node:assert/strict";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { InlineKeyboardButton, InlineKeyboardMarkup, InputRichBlock } from "@grammyjs/types";
import { InputFile, type RawApi } from "grammy";
import { loginDetail } from "./config.ts";
import { renderMarkdown, splitClassic, type ClassicText } from "./markdown.ts";
import { StateStoreError, type SentMessage, type Store } from "./store.ts";
import { ApiError, maxUploadBytes, TransportError, type GrammySignal, type TelegramTransport } from "./transport.ts";
import type { Attachment, Button, OutboundMessage, SendResult } from "./types.ts";
import { backoff, conversation, delay, numericMessageId, safeFilename, type Conversation } from "./util.ts";

const megabyte = 1024 * 1024;
const emptyKeyboard: InlineKeyboardMarkup = { inline_keyboard: [] };
const emptyText: ClassicText = { text: "", entities: [] };
const unknownSend = "Telegram 可能已经收到了这条消息。为免重复发送，请先在聊天里确认。";
const invalidConversation = "Telegram 会话地址格式不对，应为聊天 ID，或聊天 ID:话题 ID。";

interface Upload extends Attachment {
  name: string;
  size: number;
}

type TextPiece = { kind: "text"; body: ClassicText }
  | { kind: "rich"; blocks: InputRichBlock<never>[]; fallback: ClassicText[] };
type CaptionPiece = { kind: "media"; caption?: ClassicText };
type Addressed = {
  replyTo?: number;
  keyboard?: InlineKeyboardMarkup;
};
export type Piece = (TextPiece | (CaptionPiece & { file: Upload })) & Addressed;
type EditPiece = (TextPiece | CaptionPiece) & Addressed;
type Failure = Extract<SendResult, { ok: false }>;
type SendOutcome = SentMessage | Piece[];
const unsupportedRich = new Set<string>();

class RateLimited extends Error {
  readonly retryAfterMs: number;
  constructor(ms: number) {
    super("Telegram 要求稍后再发。");
    this.retryAfterMs = ms;
  }
}

class LocalFileError extends Error {}

interface SenderOptions {
  transport: TelegramTransport;
  stateDir: string;
  scope: string;
  signal: AbortSignal;
  store: () => Store;
  needsLogin: () => void;
  authorized: () => boolean;
}

interface EditBatch {
  message: OutboundMessage;
  waiters: Array<(result: SendResult) => void>;
}

const success = (messageIds: string[]): SendResult => ({ ok: true, messageIds });
const failure = (reason: Failure["reason"], detail: string): Failure => ({ ok: false, reason, detail });

function params(chat: Conversation, piece?: Addressed) {
  const { key: _, ...address } = chat;
  return {
    ...address,
    ...(piece?.replyTo === undefined ? {} : {
      reply_parameters: { message_id: piece.replyTo, allow_sending_without_reply: true },
    }),
    ...(piece?.keyboard ? { reply_markup: piece.keyboard } : {}),
  };
}

function classicPieces(chunks: ClassicText[]): TextPiece[] {
  return chunks.map(body => ({ kind: "text", body }));
}

function fallbackPieces(piece: Extract<Piece, { kind: "rich" }>): Piece[] {
  const pieces: Piece[] = classicPieces(piece.fallback);
  pieces[0].replyTo = piece.replyTo;
  pieces[pieces.length - 1].keyboard = piece.keyboard;
  return pieces;
}

function visible(text: string) {
  return text.trim() ? text : `\u200b${text}`;
}

function voiceFile(file: Upload) {
  const mime = file.mime.split(";")[0].trim().toLowerCase();
  return /^(?:audio\/(?:ogg|opus|mpeg|mp3|mp4|x-m4a|m4a)|application\/ogg)$/.test(mime)
    || ((!mime || mime === "application/octet-stream") && /\.(?:ogg|opus|mp3|m4a)$/i.test(file.name));
}

async function uploads(attachments: Attachment[]): Promise<Upload[]> {
  return Promise.all(attachments.map(async file => {
    const name = safeFilename(file.name || basename(file.path), "附件");
    const details = await stat(file.path).catch(() => undefined);
    if (!details?.isFile()) throw new LocalFileError(`找不到或读不到附件「${name}」。`);
    if (details.size > maxUploadBytes) throw new LocalFileError(`附件「${name}」超过 Telegram 的 50 MB 上传上限。`);
    await access(file.path, constants.R_OK).catch(() => { throw new LocalFileError(`读不到附件「${name}」。`); });
    return { ...file, size: details.size, name };
  }));
}

export class Sender {
  private readonly options: SenderOptions;
  private readonly transport: TelegramTransport;
  private readonly richKey: string;
  private readonly signal: AbortSignal;
  private readonly conversations = new Map<string, Promise<unknown>>();
  private readonly cooling = new Map<string, number>();
  private readonly edits = new Map<string, EditBatch>();
  private readonly editWorkers = new Map<string, Promise<void>>();
  private readonly lastEdit = new Map<string, number>();

  constructor(options: SenderOptions) {
    this.options = options;
    this.transport = options.transport;
    this.signal = options.signal;
    this.richKey = `${this.transport.config.apiRoot.replace(/\/+$/, "")}|${this.options.scope}`;
  }

  private store() {
    return this.options.store();
  }

  private serial<T>(chat: Conversation, task: () => Promise<T>): Promise<T> {
    const next = (this.conversations.get(chat.key) ?? Promise.resolve()).then(task);
    const settled = next.then(() => {}, () => {});
    this.conversations.set(chat.key, settled);
    void settled.then(() => {
      if (this.conversations.get(chat.key) === settled) this.conversations.delete(chat.key);
    });
    return next;
  }

  async drained() {
    await Promise.allSettled([...this.conversations.values(), ...this.editWorkers.values()]);
  }

  private cool(chat: Conversation, wait: number) {
    this.cooling.set(chat.key, Math.max(this.cooling.get(chat.key) ?? 0, Date.now() + wait));
  }

  private async waitToRetry(ms: number) {
    try {
      await delay(ms, this.signal);
    } catch {
      throw new TransportError(true);
    }
  }

  private async retry<T>(chat: Conversation, task: () => Promise<T>, retryUnsent: boolean): Promise<T> {
    const config = this.transport.config;
    let rateRetries = 0;
    let networkRetries = 0;
    for (;;) {
      if (this.signal.aborted) throw new TransportError(true);
      if (!this.options.authorized()) throw new ApiError(401);
      const remaining = (this.cooling.get(chat.key) ?? 0) - Date.now();
      if (remaining > 0) {
        if (remaining > config.maxRateLimitWaitSeconds * 1000) throw new RateLimited(remaining);
        await this.waitToRetry(remaining);
        continue;
      }
      this.cooling.delete(chat.key);
      try {
        return await task();
      } catch (error) {
        if (error instanceof ApiError && error.code === 429) {
          const wait = error.retryAfterMs;
          this.cool(chat, wait);
          if (wait > config.maxRateLimitWaitSeconds * 1000 || rateRetries++ >= 2) throw new RateLimited(wait);
          continue;
        }
        if (!retryUnsent || !(error instanceof TransportError && error.beforeSend)
          || networkRetries >= 2 || this.signal.aborted) throw error;
        await this.waitToRetry(backoff(networkRetries++, config.retryBaseMs, config.retryMaxMs));
      }
    }
  }

  private explain(error: unknown): Failure {
    if (error instanceof RateLimited) {
      return { ...failure("rate-limited", "Telegram 限制了发送频率，请过一会儿再试。"), retryAfterMs: error.retryAfterMs };
    }
    if (error instanceof LocalFileError) return failure("unsupported", error.message);
    if (error instanceof StateStoreError) return failure("unknown", error.message);
    if (error instanceof ApiError) {
      if (error.code === 401 || error.code === 404) {
        this.options.needsLogin();
        return failure("auth", loginDetail(this.options.stateDir));
      }
      if (error.code === 403) {
        return failure("window-closed", "Bot 无法给这个会话发消息。请先打开 Bot 私聊并点「开始」、解除拉黑，或把 Bot 加回群里。");
      }
      if (error.code === 400 || error.code === 413) {
        return failure("unsupported", "Telegram 拒绝了这项操作。请检查消息、附件或目标会话是否有效。");
      }
    }
    if (error instanceof TransportError && error.beforeSend) {
      return failure("network", error.proxy ? "Telegram 代理没连上，请检查地址、密码和运行状态。" : "连不上 Telegram，请检查网络和代理。");
    }
    return failure("unknown", unknownSend);
  }

  private keyboard(buttons: Button[] | undefined): InlineKeyboardMarkup | undefined {
    if (!buttons?.length) return;
    const rows: InlineKeyboardButton[][] = [];
    let short: InlineKeyboardButton[] = [];
    for (const button of buttons) {
      const entry = {
        text: button.label || button.id || "继续",
        callback_data: this.store().encodeButton(this.options.scope, button.id),
        ...(button.style === "primary" || button.style === "danger" ? { style: button.style } : {}),
      } satisfies InlineKeyboardButton;
      if (Array.from(entry.text).length > 12) {
        if (short.length) rows.push(short);
        rows.push([entry]);
        short = [];
      } else {
        short.push(entry);
        if (short.length === 3) {
          rows.push(short);
          short = [];
        }
      }
    }
    if (short.length) rows.push(short);
    return { inline_keyboard: rows };
  }

  private textPlan(source: string, preferRich = false): TextPiece[] {
    const mode = this.transport.config.richMessages;
    const useRich = mode !== "off" && !unsupportedRich.has(this.richKey);
    const { classic, rich } = renderMarkdown(source, useRich);
    const chunks = splitClassic(classic);
    if (chunks.length && rich && (preferRich || mode === "always" || rich.interesting)) {
      return [{ kind: "rich", blocks: rich.blocks, fallback: chunks }];
    }
    return classicPieces(chunks);
  }

  private plan(message: OutboundMessage, files: Upload[]): Piece[] {
    const source = message.text.trim() ? message.text : "";
    const caption = files.length === 1 && source ? renderMarkdown(source, false).classic : undefined;
    const pieces: Piece[] = files.length === 1 && (!caption || caption.text.length <= 1024)
      ? [{ kind: "media", file: files[0], caption }]
      : [...this.textPlan(source), ...files.map((file): Piece => ({ kind: "media", file }))];
    if (!pieces.length) return pieces;
    pieces[0].replyTo = numericMessageId(message.replyTo);
    const lastText = pieces.findLastIndex(piece => piece.kind !== "media");
    pieces[lastText === -1 ? pieces.length - 1 : lastText].keyboard = this.keyboard(message.buttons);
    return pieces;
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    const chat = conversation(message.conversation);
    if (!chat) return failure("unsupported", invalidConversation);
    return this.serial(chat, () => this.sendSerial(chat, message)).catch(error => this.explain(error));
  }

  private async sendSerial(chat: Conversation, message: OutboundMessage): Promise<SendResult> {
    this.signal.throwIfAborted();
    const store = this.store();
    const bot = this.options.scope;
    store.cleanup();
    const read = () => store.ledger(bot, chat.key, message.key);
    const stored = read();
    if (stored?.some(slot => slot.state === "unknown" || slot.state === "in-flight")) {
      return failure("unknown", unknownSend);
    }
    if (stored?.every(slot => slot.state === "sent")) return success(stored.map(slot => (slot.sent ?? invariantFailure("Expected slot.sent")).id));
    if (!this.options.authorized()) {
      return this.partial(this.explain(new ApiError(401)), stored?.filter(slot => slot.state === "sent").length ?? 0,
        stored?.length ?? 0);
    }
    if (!stored || stored.every(slot => slot.state === "pending")) {
      const files = await uploads(message.attachments ?? []);
      this.signal.throwIfAborted();
      const plan = this.plan(message, files);
      if (!plan.length) return failure("unsupported", "这条消息没有文字或附件可发。");
      store.createLedger(bot, chat.key, message.key, plan);
    } else {
      const pending = stored.flatMap(slot => slot.state === "pending" && slot.piece.kind === "media" ? [slot.piece.file] : []);
      try {
        await uploads(pending);
      } catch (error) {
        return this.partial(this.explain(error), stored.filter(slot => slot.state === "sent").length, stored.length);
      }
    }
    this.signal.throwIfAborted();

    for (;;) {
      const plan = read() ?? invariantFailure("Expected read");
      if (plan.some(slot => slot.state === "unknown" || slot.state === "in-flight")) return failure("unknown", unknownSend);
      const index = plan.findIndex(slot => slot.state === "pending");
      if (index < 0) return success(plan.map(slot => (slot.sent ?? invariantFailure("Expected slot.sent")).id));
      this.signal.throwIfAborted();
      const piece = store.claim(bot, chat.key, message.key, index);
      if (!piece) continue;
      try {
        const outcome = await this.sendPiece(chat, piece);
        store.finish(bot, chat.key, message.key, index, outcome);
      } catch (error) {
        const result = this.explain(error);
        store.finish(bot, chat.key, message.key, index, result.reason === "unknown" ? "unknown" : "pending");
        return this.partial(result, index, plan.length);
      }
    }
  }

  private partial(result: Failure, completed: number, total: number): Failure {
    if (completed && ["auth", "unsupported", "window-closed"].includes(result.reason)) {
      return { ...result, detail: `${result.detail} 已发出 ${completed}/${total} 条。` };
    }
    return result;
  }

  private call<T>(
    chat: Conversation, execute: (api: RawApi, signal: GrammySignal) => Promise<T>,
    options: { timeoutMs?: number; retryUnsent?: boolean } = {},
  ) {
    return this.retry(chat, () => this.transport.call(this.signal, execute, options.timeoutMs), options.retryUnsent ?? false);
  }

  private async sendPiece(chat: Conversation, piece: Piece): Promise<SendOutcome> {
    const common = params(chat, piece);
    let id: number;
    if (piece.kind === "rich") {
      if (unsupportedRich.has(this.richKey)) return fallbackPieces(piece);
      try {
        id = (await this.call(chat, (api, signal) => api.sendRichMessage({
          ...common, rich_message: { blocks: piece.blocks },
        }, signal), { retryUnsent: true })).message_id;
      } catch (error) {
        if (!this.richRejected(error)) throw error;
        return fallbackPieces(piece);
      }
    } else if (piece.kind === "text") {
      id = (await this.withEntities(piece.body, (body, entities) => this.call(chat, (api, signal) =>
        api.sendMessage({ ...common, text: visible(body), entities }, signal), { retryUnsent: true }))).message_id;
    } else {
      id = await this.sendMedia(chat, piece);
    }
    if (!Number.isSafeInteger(id) || id <= 0) throw new TransportError();
    return { id: String(id), kind: piece.kind, keyboard: Boolean(piece.keyboard?.inline_keyboard.length) };
  }

  private richRejected(error: unknown) {
    if (!(error instanceof ApiError)) return false;
    if (error.code === 404) unsupportedRich.add(this.richKey);
    return error.code === 400 || error.code === 404;
  }

  private async withEntities<T>(
    body: ClassicText, execute: (text: string, entities?: ClassicText["entities"]) => Promise<T>,
  ): Promise<T> {
    try {
      return await execute(body.text, body.entities.length ? body.entities : undefined);
    } catch (error) {
      if (!body.entities.length || !(error instanceof ApiError && error.code === 400 && error.format)) throw error;
      return execute(body.text);
    }
  }

  private async sendMedia(chat: Conversation, piece: Extract<Piece, { kind: "media" }>) {
    const { file, caption } = piece;
    const common = params(chat, piece);
    const method = file.kind === "image" && file.size <= 10 * megabyte ? "sendPhoto"
      : file.kind === "voice" && voiceFile(file) ? "sendVoice" : "sendDocument";
    const attempt = (kind: typeof method) => this.withEntities(caption ?? emptyText, (text, entities) =>
      this.call<{ message_id: number }>(chat, (api, signal) => {
        const data = { ...common, caption: text || undefined, caption_entities: entities };
        const input = new InputFile(file.path, `"${file.name}"`);
        if (kind === "sendPhoto") return api.sendPhoto({ ...data, photo: input }, signal);
        if (kind === "sendVoice") return api.sendVoice({ ...data, voice: input }, signal);
        return api.sendDocument({ ...data, document: input }, signal);
      }, { timeoutMs: this.transport.transferTimeout(file.size), retryUnsent: true }));
    try {
      return (await attempt(method)).message_id;
    } catch (error) {
      if (method === "sendDocument" || !(error instanceof ApiError && [400, 413].includes(error.code))) throw error;
      return (await attempt("sendDocument")).message_id;
    }
  }

  async edit(conversationId: string, messageId: string, message: OutboundMessage): Promise<SendResult> {
    const chat = conversation(conversationId);
    const id = numericMessageId(messageId);
    if (!chat || id === undefined) return failure("unsupported", chat ? "Telegram 消息 ID 格式不对。" : invalidConversation);
    if (this.signal.aborted) return failure("unknown", "Telegram 通道已停止。");
    const key = `${chat.key}/${id}`;
    const result = new Promise<SendResult>(resolve => {
      const current = this.edits.get(key);
      if (current) {
        current.message = message;
        current.waiters.push(resolve);
      } else {
        this.edits.set(key, { message, waiters: [resolve] });
      }
    });
    if (!this.editWorkers.has(key)) {
      const worker = this.workEdits(chat, String(id), key);
      this.editWorkers.set(key, worker);
    }
    return result;
  }

  private async workEdits(chat: Conversation, id: string, key: string) {
    const interval = this.transport.config.editIntervalMs * (chat.chat_id < 0 ? 3 : 1);
    try {
      while (this.edits.has(key)) {
        const remaining = (this.lastEdit.get(key) ?? 0) + interval - Date.now();
        if (remaining > 0) await delay(remaining, this.signal);
        await this.serial(chat, async () => {
          this.signal.throwIfAborted();
          const batch = this.edits.get(key) ?? invariantFailure("Expected this.edits.get");
          this.edits.delete(key);
          let result: SendResult;
          try {
            result = await this.editSerial(chat, id, batch.message);
          } catch (error) {
            result = this.explain(error);
          }
          // Connection setup, formatting and retries can consume the whole
          // interval. Start the cooldown after the previous edit settles.
          this.lastEdit.delete(key);
          this.lastEdit.set(key, Date.now());
          if (this.lastEdit.size > 10_000) this.lastEdit.delete((this.lastEdit.keys().next().value ?? invariantFailure("Expected this.lastEdit.keys")));
          batch.waiters.forEach(resolve => { resolve(result); });
        });
      }
    } catch {
      this.edits.get(key)?.waiters.forEach(resolve => { resolve(failure("unknown", "Telegram 通道已停止。")); });
      this.edits.delete(key);
    } finally {
      this.editWorkers.delete(key);
    }
  }

  private async editSerial(chat: Conversation, id: string, message: OutboundMessage): Promise<SendResult> {
    const store = this.store();
    const bot = this.options.scope;
    const previous = store.group(bot, chat.key, id) ?? [{ id, kind: "text", keyboard: false }];
    const editable = previous.filter((part, index) => index === 0 || part.kind !== "media");
    const media = previous.slice(1).filter(part => part.kind === "media");
    const save = () => store.saveGroup(bot, chat.key, [...editable, ...media]);
    const keyboard = this.keyboard(message.buttons) ?? emptyKeyboard;
    const root = editable[0];
    const text = message.text.trim() ? message.text : "";
    const captionPlan = (): EditPiece[] => {
      const chunks = splitClassic(renderMarkdown(text, false).classic, 4096, 1024);
      return [{ kind: "media", caption: chunks.shift() ?? emptyText }, ...classicPieces(chunks)];
    };
    let plan: EditPiece[] = root.kind === "media" ? captionPlan() : this.textPlan(text, root.kind === "rich");
    if (!plan.length) plan.push({ kind: "text", body: emptyText });

    for (let index = 0; index < plan.length;) {
      const part = { ...plan[index], keyboard: index === plan.length - 1 ? keyboard : emptyKeyboard };
      const current = editable[index];
      if (current) {
        let changed: boolean;
        try {
          changed = await this.editPiece(chat, current, part);
        } catch (error) {
          if (index !== 0 || part.kind === "media"
            || !(error instanceof ApiError && error.code === 400 && error.noEditableText)) throw error;
          plan = captionPlan();
          continue;
        }
        if (!changed && part.kind === "rich") {
          plan.splice(index, 1, ...fallbackPieces(part));
          continue;
        }
        editable[index] = { id: current.id, kind: part.kind, keyboard: Boolean(part.keyboard?.inline_keyboard.length) };
      } else if (part.kind !== "media") {
        const sent = await this.sendPiece(chat, { ...part, keyboard: part.keyboard?.inline_keyboard.length ? part.keyboard : undefined });
        if (Array.isArray(sent)) {
          plan.splice(index, 1, ...sent);
          continue;
        }
        editable.push(sent);
      }
      save();
      index++;
    }

    while (editable.length > plan.length) {
      const excess = editable.at(-1) ?? invariantFailure("Expected editable.at");
      try {
        await this.call(chat, (api, signal) => api.deleteMessage({ ...params(chat), message_id: Number(excess.id) }, signal));
      } catch (error) {
        if (!(error instanceof ApiError && error.missingDelete)) throw error;
      }
      editable.pop();
      save();
    }
    for (const part of media) {
      if (!part.keyboard) continue;
      await this.ignoreUnmodified(() => this.call(chat, (api, signal) => api.editMessageReplyMarkup({
        ...params(chat), message_id: Number(part.id), reply_markup: emptyKeyboard,
      }, signal)));
      part.keyboard = false;
      save();
    }
    return success([...editable, ...media].map(part => part.id));
  }

  private async editPiece(chat: Conversation, current: SentMessage, piece: EditPiece): Promise<boolean> {
    const common = { ...params(chat, piece), message_id: Number(current.id) };
    if (piece.kind === "rich") {
      if (unsupportedRich.has(this.richKey)) return false;
      try {
        await this.ignoreUnmodified(() => this.call(chat, (api, signal) =>
          api.editMessageText({ ...common, rich_message: { blocks: piece.blocks } }, signal)));
      } catch (error) {
        if (error instanceof ApiError && error.noEditableText) throw error;
        if (!this.richRejected(error)) throw error;
        return false;
      }
    } else if (piece.kind === "media") {
      await this.withEntities(piece.caption ?? emptyText, (caption, entities) =>
        this.ignoreUnmodified(() => this.call(chat, (api, signal) =>
          api.editMessageCaption({ ...common, caption, caption_entities: entities }, signal))));
    } else {
      await this.withEntities(piece.body, (body, entities) =>
        this.ignoreUnmodified(() => this.call(chat, (api, signal) =>
          api.editMessageText({ ...common, text: visible(body), entities }, signal))));
    }
    return true;
  }

  private async ignoreUnmodified(execute: () => Promise<unknown>) {
    try {
      await execute();
    } catch (error) {
      if (!(error instanceof ApiError && error.notModified)) throw error;
    }
  }

  async typing(conversationId: string) {
    const chat = conversation(conversationId);
    if (!chat || this.signal.aborted || (this.cooling.get(chat.key) ?? 0) > Date.now()) return;
    await this.transport.call(this.signal, (api, signal) => api.sendChatAction({
      ...params(chat), action: "typing",
    }, signal), Math.min(this.transport.config.requestTimeoutMs, 5_000)).catch(error => {
      if (error instanceof ApiError && error.code === 429) this.cool(chat, error.retryAfterMs);
    });
  }
}

import { fail as invariantFailure } from "node:assert/strict";
import { createHash } from "node:crypto";
import { BotError, botRequest, checkBot, HttpError, isAuth, isConnectError, type BotResponse } from "./api.ts";
import { LocalMediaError, readMedia, uploadMedia } from "./cdn.ts";
import { backoff, pause, type Logger, type WeixinAccount, type WeixinConfig } from "./config.ts";
import type { Button, OutboundMessage, SendResult } from "./contract.ts";
import { filterMarkdown, length, splitMarkdown } from "./markdown.ts";
import { activeChoices, type Conversation, type Outbox, type State } from "./state.ts";

type Failure = Extract<SendResult, { ok: false }>;

export const stopped: Failure = { ok: false, reason: "network", detail: "微信通道已停止或正在切换账号。" };
export const needsLogin: Failure = { ok: false, reason: "auth", detail: "请运行 pa-weixin login 扫码登录。" };
const noWindow: Failure = { ok: false, reason: "window-closed", detail: "请先在微信里给机器人发一条消息。" };
const receiptless: Failure = { ok: false, reason: "unknown",
  detail: "微信没有返回消息编号。近期有些账号遇到这种情况时，手机上看不到消息。" };

export interface SendDiagnostic {
  ret: number | null;
  errmsg: string;
  has_message_id: boolean;
  message_id_suffix?: string;
}

interface Options {
  account: WeixinAccount;
  state: State;
  config: WeixinConfig;
  now: () => number;
  signal: AbortSignal;
  isStale: () => boolean;
  onAuth: () => void;
  onAttempt?: (key: string, info: SendDiagnostic) => void;
  logger?: Logger;
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function makePlan(m: OutboundMessage, hash: string, limit: number, nextNumber: number): Outbox {
  const choices = (m.buttons ?? []).map((button, index) => ({ ...button, number: nextNumber + index, part: 0 }));
  const text = filterMarkdown(m.text);
  const parts = text.trim() ? splitMarkdown(text, limit) : [];
  if (choices.length) {
    const rows = choices.map((choice) => `${choice.number}. ${filterMarkdown(choice.label).replace(/\s*\n\s*/g, " ")}`);
    const menu = "回复数字选择：\n" + rows.join("\n");
    if (length((parts.at(-1) ?? "") + "\n\n" + menu) <= limit && parts.length) {
      parts[parts.length - 1] += "\n\n" + menu;
      for (const choice of choices) choice.part = parts.length - 1;
    } else if (length(menu) <= limit) {
      for (const choice of choices) choice.part = parts.length;
      parts.push(menu);
    } else {
      let current = "回复数字选择：";
      for (let i = 0; i < choices.length; i++) {
        if (length(current + "\n" + rows[i]) > limit) {
          parts.push(...splitMarkdown(current, limit));
          current = "";
        }
        choices[i].part = parts.length;
        current += (current ? "\n" : "") + rows[i];
      }
      parts.push(...splitMarkdown(current, limit));
    }
  }

  return {
    key: m.key, conversation: m.conversation, hash, choices, answered: false,
    parts: [...parts, ...(m.attachments ?? []).map(() => undefined)].map((text, index) => ({
      clientId: "pa-weixin-" + digest(JSON.stringify([m.key, index])).slice(0, 32), text,
    })),
  };
}

function coolDown(kind: "window-closed" | "rate-limited", retryAfterMs: number): Failure {
  return {
    ok: false, reason: kind, retryAfterMs,
    detail: kind === "window-closed" ? "微信回复窗口已关闭，请对方先发一条消息。" : "微信发送频率受限，请稍后再试。",
  };
}

function mapFailure(error: unknown, beforeSend: boolean, conversation: Conversation, o: Options): Failure {
  const withErrmsg = (failure: Failure): Failure => error instanceof BotError && error.errmsg
    ? { ...failure, detail: failure.detail + " 微信返回：" + error.errmsg }
    : failure;
  if (isAuth(error)) {
    o.onAuth();
    return withErrmsg({ ...needsLogin, detail: "微信登录已失效，请运行 pa-weixin login 重新扫码。" });
  }
  if (error instanceof LocalMediaError) return { ok: false, reason: "unsupported", detail: error.message };
  if (error instanceof BotError && error.ret === -2 && !error.rateLimited) {
    o.state.setCooldown(o.account.ilinkBotId, conversation, "window-closed", o.now() + o.config.windowCooldownMs);
    return withErrmsg(coolDown("window-closed", o.config.windowCooldownMs));
  }
  if (error instanceof BotError && error.ret === -2 || error instanceof HttpError && error.status === 429) {
    const header = error instanceof HttpError ? error.retryAfter?.trim() : undefined;
    const hinted = !header ? NaN : /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - o.now();
    const delay = Number.isFinite(hinted) ? Math.max(0, hinted) :
      Math.min(o.config.rateLimitMaxMs, o.config.rateLimitBaseMs * 2 ** Math.min(30, conversation.rate_count));
    o.state.setCooldown(o.account.ilinkBotId, conversation, "rate-limited", o.now() + delay);
    return withErrmsg(coolDown("rate-limited", delay));
  }
  if (isConnectError(error)) return { ok: false, reason: "network", detail: "无法连接微信服务器。" };
  if (beforeSend) return { ok: false, reason: "network",
    detail: error instanceof BotError ? error.message : "微信附件上传失败，消息尚未发送。" };
  if (error instanceof BotError) return { ok: false, reason: "unknown", detail: error.message };
  if (error instanceof HttpError && error.status < 500) {
    return { ok: false, reason: "unknown", detail: `微信拒绝了：ret=HTTP ${error.status} errmsg=` };
  }
  return { ok: false, reason: "unknown", detail: "发送后没有收到有效回执，微信可能已经收到这条消息。" };
}

function diagnostic(value: unknown): SendDiagnostic {
  if (value instanceof HttpError) return { ret: null, errmsg: `HTTP ${value.status}`, has_message_id: false };
  const response = value as BotResponse | undefined;
  const ret = response?.ret ?? response?.errcode;
  const id = value instanceof BotError ? value.messageId : response?.message_id;
  return { ret: typeof ret === "number" ? ret : null, errmsg: response?.errmsg ?? "",
    has_message_id: !!id, ...(typeof id === "string" && id ? { message_id_suffix: id.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(-6) } : {}) };
}

interface TypingState {
  ticket?: string;
  refreshAt: number;
  failures: number;
  lastStart: number;
  active: boolean;
  timer?: NodeJS.Timeout;
}

export function createOutbound(o: Options) {
  const { account, state, config, now, signal } = o;
  const accountId = account.ilinkBotId;
  const inFlight = new Map<string, Promise<SendResult>>();
  const queues = new Map<string, Promise<SendResult>>();
  const lastPost = new Map<string, number>();
  const typingState = new Map<string, TypingState>();
  const typingJobs = new Map<string, Promise<void>>();
  const recordAttempt = (key: string, value: unknown) => {
    try { o.onAttempt?.(key, diagnostic(value)); } catch { o.logger?.warn?.("无法写入微信试用记录。"); }
  };

  const cancelTimers = () => {
    for (const entry of typingState.values()) clearTimeout(entry.timer);
  };
  signal.addEventListener("abort", cancelTimers, { once: true });

  function setTyping(conversation: string, active: boolean): Promise<void> {
    if (signal.aborted || o.isStale() || conversation.startsWith("group:")) return Promise.resolve();
    const job = (typingJobs.get(conversation) ?? Promise.resolve()).then(async () => {
      if (signal.aborted || o.isStale()) return;
      let entry = typingState.get(conversation);
      if (!entry) {
        if (!active) return;
        entry = { refreshAt: 0, failures: 0, active: false, lastStart: -Infinity };
        typingState.set(conversation, entry);
      }
      if (!active) {
        clearTimeout(entry.timer);
        if (!entry.active) return;
        entry.active = false;
      } else if (now() - entry.lastStart < 5_000) {
        if (entry.active) scheduleStop(conversation, entry);
        return;
      } else if (!entry.ticket || now() >= entry.refreshAt) {
        if (now() < entry.refreshAt) return;
        try {
          const token = state.conversation(accountId, conversation)?.context_token;
          const response = await botRequest(account, config, "getconfig",
            { ilink_user_id: conversation, ...(token ? { context_token: token } : {}) }, signal);
          if (Number(response.ret) !== 0 || !response.typing_ticket) throw new Error();
          entry.ticket = response.typing_ticket;
          entry.refreshAt = now() + 86_400_000;
          entry.failures = 0;
        } catch {
          entry.refreshAt = now() + backoff(2_000, 3_600_000, entry.failures++);
          o.logger?.debug?.("暂时无法获取微信输入状态凭证。");
          return;
        }
      }

      if (!entry.ticket) return;
      if (active) entry.lastStart = now();
      const response = await botRequest(account, config, "sendtyping", {
        ilink_user_id: conversation, typing_ticket: entry.ticket, status: active ? 1 : 2,
      }, signal);
      checkBot(response);
      if (active && !signal.aborted) {
        entry.active = true;
        scheduleStop(conversation, entry);
      }
    }).catch(() => { o.logger?.debug?.("暂时无法更新微信输入状态。"); }).finally(() => {
      if (typingJobs.get(conversation) === job) typingJobs.delete(conversation);
    });
    typingJobs.set(conversation, job);
    return job;
  }

  function scheduleStop(conversation: string, entry: TypingState): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { void setTyping(conversation, false); }, config.typingTtlMs);
  }

  async function send(m: OutboundMessage, onNetwork: () => void): Promise<SendResult> {
    if (signal.aborted) return stopped;
    if (o.isStale()) return needsLogin;
    if (m.conversation.startsWith("group:")) return { ok: false, reason: "unsupported", detail: "微信机器人暂不支持向群聊发送消息。" };
    if (!m.text.trim() && !m.attachments?.length) {
      return { ok: false, reason: "unsupported", detail: "消息没有文字或附件。" };
    }

    state.pruneOutbox(now(), config.choiceTtlMs);
    const hash = digest(JSON.stringify([
      m.conversation, m.text, m.replyTo,
      m.buttons?.map((item: Button) => [item.id, item.label, item.style]) ?? [],
      m.attachments?.map((item) => [item.kind, item.path, item.name, item.mime]) ?? [],
    ]));
    let record = state.getOutbox(accountId, m.key);
    if (record && record.hash !== hash) {
      return { ok: false, reason: "unsupported", detail: "这条消息的发送编号已用于其他内容。" };
    }
    if (record?.parts.length && record.parts.every((part) => part.status === "ok")) {
      return { ok: true, messageIds: record.parts.map((part) => (part.id ?? invariantFailure("Expected part.id"))) };
    }
    const current = state.conversation(accountId, m.conversation);
    if (!current?.context_token) return noWindow;
    const existing = m.buttons?.length || record?.choices.length ? state.outboxFor(accountId, m.conversation) : [];
    const existingChoices = existing
      .flatMap((entry) => activeChoices(entry, now(), config.choiceTtlMs).map((choice) => ({ key: entry.key, number: choice.number })));
    const used = new Set(existingChoices.filter((choice) => choice.key !== m.key).map((choice) => choice.number));
    if (record && !record.answered && record.choices.some((choice) => (record ?? invariantFailure("Expected record")).parts[choice.part]?.status !== "ok" && used.has(choice.number))) {
      return { ok: false, reason: "unsupported", detail: "这条消息的选项编号已被后续消息占用。" };
    }
    if (!existingChoices.length && (m.buttons?.length || record?.choices.length)) state.resetChoiceNumbers(accountId, m.conversation);
    const high = existingChoices.reduce((max, choice) => Math.max(max, choice.number),
      existingChoices.length ? current.choice_high_water : 0);
    record ??= makePlan(m, hash, config.maxTextLength, high + 1);
    if (!record.parts.length) return { ok: false, reason: "unsupported", detail: "消息没有可发送的文字或附件。" };
    let attachmentIndex = 0;
    for (const [index, part] of record.parts.entries()) {
      const attachment = part.text === undefined ? m.attachments?.[attachmentIndex++] : undefined;
      if (part.status === "ok") continue;
      if (signal.aborted) return stopped;
      if (o.isStale()) return needsLogin;
      let conversation = state.conversation(accountId, m.conversation);
      if (!conversation?.context_token) return noWindow;
      if (conversation.cooldown && conversation.cooldown_until > now()) {
        return coolDown(conversation.cooldown, conversation.cooldown_until - now());
      }

      let attempted = false;
      const previous = { ...part };
      try {
        let item: object = { type: 1, text_item: { text: part.text } };
        if (attachment) {
          const data = await readMedia(attachment, config.maxMediaBytes, signal);
          const fileHash = digest(data);
          if (part.fileHash && part.fileHash !== fileHash) throw new LocalMediaError("该发送编号对应的附件内容已变化。");
          part.fileHash = fileHash;
          onNetwork();
          item = await uploadMedia(attachment, data, m.conversation, account, config, signal);
        }
        const wait = (lastPost.get(m.conversation) ?? -Infinity) + config.partIntervalMs - performance.now();
        if (wait > 0) await pause(Math.ceil(wait), signal);
        signal.throwIfAborted();
        if (o.isStale()) return needsLogin;
        const latest = state.conversation(accountId, m.conversation) ?? invariantFailure("Expected state.conversation");
        const sendToken = latest.context_token;
        if (!sendToken) return noWindow;
        conversation = latest;
        // 请求前先落库，崩溃后同一个 key 仍使用同一 client_id。
        part.status = "unknown";
        part.id = part.clientId;
        part.visibleAt = now();
        state.saveOutbox(accountId, record, now());
        lastPost.set(m.conversation, performance.now());
        attempted = true;
        onNetwork();
        const response = await botRequest(account, config, "sendmessage", { msg: {
          from_user_id: "", to_user_id: m.conversation, client_id: part.clientId, context_token: sendToken,
          message_type: 2, message_state: 2, item_list: [item],
        } }, signal);
        checkBot(response);
        recordAttempt(m.key, response);
        const id = response.message_id;
        if (!id && config.receiptless === "unknown") {
          state.noteVisibleChoices(accountId, record);
          return response.errmsg ? { ...receiptless, detail: receiptless.detail + " 微信返回：" + response.errmsg } : receiptless;
        }
        part.status = "ok";
        part.id = id || part.clientId;
        state.transaction(() => {
          state.saveOutbox(accountId, record, now());
          state.countSend(accountId, m.conversation, sendToken);
          state.noteVisibleChoices(accountId, record);
        });
      } catch (error) {
        recordAttempt(m.key, error);
        if (attempted && (isConnectError(error) || error instanceof BotError ||
            error instanceof HttpError && error.status >= 400 && error.status < 500)) {
          record.parts[index] = previous;
          state.saveOutbox(accountId, record, now());
        } else if (attempted) {
          state.noteVisibleChoices(accountId, record);
        }
        if (signal.aborted && !attempted) return stopped;
        return mapFailure(error, !attempted, conversation, o);
      }
    }
    return { ok: true, messageIds: record.parts.map((part) => (part.id ?? invariantFailure("Expected part.id"))) };
  }

  return {
    send(m: OutboundMessage): Promise<SendResult> {
      const existing = inFlight.get(m.key);
      if (existing) return existing;
      let usedNetwork = false;
      const job = (queues.get(m.conversation) ?? Promise.resolve()).then(() => send(m, () => { usedNetwork = true; })).catch((): Failure => {
        return { ok: false, reason: "network", detail: "无法读写微信通道的发送记录。" };
      }).finally(async () => {
        try {
          if (usedNetwork) await setTyping(m.conversation, false).catch(() => {});
        } finally {
          inFlight.delete(m.key);
          if (queues.get(m.conversation) === job) queues.delete(m.conversation);
        }
      });
      inFlight.set(m.key, job);
      queues.set(m.conversation, job);
      return job;
    },
    typing: (conversation: string) => setTyping(conversation, true),
    async drain() {
      cancelTimers();
      await Promise.allSettled([...inFlight.values(), ...typingJobs.values()]);
      signal.removeEventListener("abort", cancelTimers);
    },
  };
}

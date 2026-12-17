import { fail as invariantFailure } from "node:assert/strict";
import { createHash } from "node:crypto";
import { asApiError, failure, IM, messagePath, type FeishuHttp } from "./http.ts";
import { obj, str } from "./inbound.ts";
import { checkAttachment, upload, type Uploaded } from "./media.ts";
import { fallbackText, postUpdate, renderOutbound } from "./render.ts";
import type { SendPlan, Store } from "./store.ts";
import { delay, Limiter } from "./timing.ts";
import type { FeishuOptions, OutboundMessage, RenderedMessage, SendResult } from "./types.ts";

const UUID_WINDOW = 60 * 60_000;
const expiredIntent = () => failure("unknown", "这条消息的发送结果仍未知，已超过飞书的一小时去重期限。请先在会话里核对。");
export const stopped = () => failure("network", "飞书通道暂未运行，请启动后重试。");

interface EditWork {
  message: OutboundMessage;
  done: Array<(result: SendResult) => void>;
}

interface EditBatch {
  pending?: EditWork;
  active?: EditWork;
  limiter: Limiter;
  job?: Promise<void>;
  idle?: NodeJS.Timeout;
}

export class Outbound {
  private readonly http: FeishuHttp;
  private readonly store: Store;
  private readonly options: FeishuOptions;
  private readonly now: () => number;
  private readonly application: Limiter;
  private readonly conversations = new Map<string, { limiter: Limiter; idle?: NodeJS.Timeout }>();
  private readonly sends = new Map<string, Promise<SendResult>>();
  private readonly lanes = new Map<string, Promise<SendResult>>();
  private readonly edits = new Map<string, EditBatch>();

  constructor(http: FeishuHttp, store: Store, options: FeishuOptions) {
    this.http = http;
    this.store = store;
    this.options = options;
    this.now = options.now ?? Date.now;
    this.application = new Limiter(options.config.rateLimits?.appQps ?? 50);
  }

  async stop(): Promise<void> {
    for (const conversation of this.conversations.values()) clearTimeout(conversation.idle);
    for (const batch of this.edits.values()) clearTimeout(batch.idle);
    await Promise.allSettled([...this.sends.values(), ...Array.from(this.edits.values(), batch => batch.job)]);
  }

  send(message: OutboundMessage): Promise<SendResult> {
    if (this.http.signal.aborted) return Promise.resolve(stopped());
    const prior = this.sends.get(message.key);
    if (prior) return prior;
    let plan: SendPlan;
    try {
      plan = this.store.plan(message.key) ?? this.savePlan(message);
    } catch (error) {
      return Promise.resolve(error instanceof RangeError ? failure("unsupported", error.message) :
        failure("unknown", "暂时无法保存飞书发送进度。请保留原来的 key 重试。"));
    }

    const lane = this.lanes.get(plan.conversation);
    const task = Promise.resolve(lane).then(() => this.sendPlan(message.key, plan)).catch(error =>
      this.http.signal.aborted ? stopped() : asApiError(error).result,
    ).finally(() => {
      this.sends.delete(message.key);
      if (this.lanes.get(plan.conversation) === task) {
        this.lanes.delete(plan.conversation);
        const entry = this.conversations.get(plan.conversation);
        if (entry && !this.http.signal.aborted) {
          clearTimeout(entry.idle);
          entry.idle = setTimeout(() => this.conversations.delete(plan.conversation), entry.limiter.retention);
          entry.idle.unref();
        }
      }
    });
    this.sends.set(message.key, task);
    this.lanes.set(plan.conversation, task);
    return task;
  }

  private savePlan(message: OutboundMessage): SendPlan {
    if (!message.conversation.startsWith("oc_") && !message.conversation.startsWith("ou_")) {
      throw new RangeError("飞书会话应使用 oc_ 开头的会话 ID 或 ou_ 开头的用户 Open ID。");
    }
    const prefix = `feishu:${this.store.account}:`;
    const replyTo = message.replyTo?.startsWith(prefix) ? message.replyTo.slice(prefix.length) : message.replyTo;
    const parts = [
      ...renderOutbound(message, this.options.config).map(render => ({ render })),
      ...(message.attachments ?? []).map(attachment => ({ attachment })),
    ];
    if (!parts.length) throw new RangeError("这条飞书消息没有文字、按钮或附件可发送。");
    return this.store.savePlan(message.key, {
      conversation: message.conversation, replyTo,
      inThread: !!message.inThread || this.options.config.threads === "thread",
      urgent: message.presentation?.kind === "approval" && this.options.config.urgent === "app",
      partial: message.partial,
      parts,
    });
  }

  private async acquire(conversation: string): Promise<void> {
    let entry = this.conversations.get(conversation);
    if (!entry) {
      entry = { limiter: new Limiter(this.options.config.rateLimits?.conversationQps ?? 5) };
      this.conversations.set(conversation, entry);
    }
    clearTimeout(entry.idle);
    await entry.limiter.wait(this.http.signal, this.application);
  }

  private async sendPlan(key: string, plan: SendPlan): Promise<SendResult> {
    this.http.signal.throwIfAborted();
    const ids: string[] = [];
    let approvalId: string | undefined;
    const parts = plan.parts.map((part, index) => ({ part, index, state: this.store.part(key, index) }));
    if (parts.some(({ state }) => state.unknown_at !== null && !state.message_id && this.now() - state.unknown_at >= UUID_WINDOW)) {
      return expiredIntent();
    }
    // Prepare every attachment before publishing any text. Uploaded keys are
    // invisible to the recipient and let a retry resume even if files moved.
    for (const { part, state } of parts) {
      if ("attachment" in part && !state.message_id && !state.upload) await checkAttachment(this.http, part.attachment);
    }
    for (const { part, index, state } of parts) {
      if ("attachment" in part && !state.message_id && !state.upload) {
        state.upload = JSON.stringify(await upload(this.http, part.attachment));
        try {
          this.store.updatePart(key, index, { upload: state.upload });
        } catch {
          return failure("network", "暂时无法保存飞书附件的上传进度，请稍后重试。");
        }
      }
    }
    for (const { part, index, state } of parts) {
      if (!state.message_id) {
        const rendered = "render" in part ? part.render : JSON.parse((state.upload ?? invariantFailure("Expected state.upload"))) as Uploaded;
        const result = await this.sendPart(key, index, plan, rendered);
        if (!result.ok) return result;
        ids.push(...result.messageIds);
      } else {
        ids.push(state.message_id);
      }
      if ("render" in part) approvalId = ids.at(-1);
    }
    if (plan.urgent && approvalId) await this.urgent(key, plan, approvalId);
    return { ok: true, messageIds: ids };
  }

  private async sendPart(key: string, index: number, plan: SendPlan, rendered: RenderedMessage | Uploaded): Promise<SendResult> {
    const state = this.store.part(key, index);
    // Feishu's wire UUID is limited to 50 characters. Include the account,
    // immutable logical key and part number, even on the fallback paths.
    const uuid = createHash("sha256").update(JSON.stringify([this.store.account, key, index])).digest("hex").slice(0, 48);
    for (;;) {
      await this.acquire(plan.conversation);
      const now = this.now();
      if (state.unknown_at !== null && now - state.unknown_at >= UUID_WINDOW) return expiredIntent();
      const wire = state.plain && rendered.msg_type === "interactive" ? fallbackText(rendered) : rendered;
      const reply = !state.direct && plan.replyTo;
      const data = { ...wire, uuid };
      // Commit intent before the HTTP call. A crash between the commit and a
      // known response is indistinguishable from a delivered request.
      this.store.updatePart(key, index, { unknown_at: state.unknown_at ?? now });
      let response: unknown;
      try {
        response = reply
          ? await this.http.request("POST", `${messagePath(reply)}/reply`, {
            data: { ...data, reply_in_thread: plan.inThread },
          })
          : await this.http.request("POST", `${IM}/messages`, {
            params: { receive_id_type: plan.conversation.startsWith("ou_") ? "open_id" : "chat_id" },
            data: { ...data, receive_id: plan.conversation },
          });
      } catch (error) {
        const api = asApiError(error);
        if (state.unknown_at !== null && api.result.reason !== "unknown") {
          return { ...failure("unknown", "飞书仍未确认上次发送的结果。请保留原来的 key 重试。"),
            ...(api.permission && { detail: api.permission + " 上次发送结果仍未确认，请保留原来的 key 重试。" }),
            ...(api.result.retryAfterMs !== undefined && { retryAfterMs: api.result.retryAfterMs }) };
        }
        // A rejection of the replay cannot resolve whether the first request
        // reached Feishu. Keep the original intent and its one-hour limit.
        if (api.afterReplay || api.result.reason === "unknown") return api.result;
        const direct = reply && api.replyMissing ? 1 : state.direct;
        const plain = wire.msg_type === "interactive" && api.badContent && !plan.partial ? 1 : state.plain;
        this.store.updatePart(key, index, { unknown_at: null, direct, plain });
        if (direct === state.direct && plain === state.plain) return api.result;
        state.direct = direct;
        state.plain = plain;
        continue;
      }
      const id = str(obj(obj(response).data).message_id);
      this.store.updatePart(key, index, { message_id: id, msg_type: wire.msg_type, unknown_at: null });
      return { ok: true, messageIds: [id] };
    }
  }

  private async urgent(key: string, plan: SendPlan, id: string): Promise<void> {
    const recent = this.store.recent(plan.conversation);
    const target = plan.conversation.startsWith("ou_") ? plan.conversation :
      recent && (!recent.isGroup || recent.platformId === plan.replyTo) ? recent.senderId : undefined;
    if (!target || !this.store.claimUrgent(key)) return;
    try {
      await this.http.request("PATCH", `${messagePath(id)}/urgent_app`, {
        params: { user_id_type: "open_id" }, data: { user_id_list: [target] },
      });
    } catch { /* 加急失败不影响已发送的消息，HTTP 层已记录诊断。 */ }
  }

  edit(conversation: string, id: string, message: OutboundMessage): Promise<SendResult> {
    if (this.http.signal.aborted) return Promise.resolve(stopped());
    let batch = this.edits.get(id);
    if (!batch) {
      batch = { limiter: new Limiter(5) };
      this.edits.set(id, batch);
    }
    clearTimeout(batch.idle);
    const done = Promise.withResolvers<SendResult>();
    const latest = batch.pending ?? batch.active;
    if (message.partial && latest && !latest.message.partial) {
      latest.done.push(done.resolve);
    } else {
      batch.pending = { message: { ...message, conversation }, done: [...(batch.pending?.done ?? []), done.resolve] };
    }
    batch.job ??= this.flushEdits(id, batch);
    return done.promise;
  }

  private async flushEdits(id: string, batch: EditBatch): Promise<void> {
    while (batch.pending) {
      let result: SendResult = stopped();
      for (const wait of [0, 1_000, 2_000]) {
        try {
          if (wait) await delay(wait, this.http.signal);
          await batch.limiter.wait(this.http.signal);
        } catch {
          result = stopped();
          for (const resolve of batch.pending?.done ?? []) resolve(result);
          batch.pending = undefined;
          break;
        }
        if (batch.pending) {
          batch.pending.done.unshift(...(batch.active?.done ?? []));
          batch.active = batch.pending;
          batch.pending = undefined;
        }
        result = await this.editOnce(id, (batch.active ?? invariantFailure("Expected batch.active")).message).catch(error =>
          error instanceof RangeError ? failure("unsupported", error.message) : asApiError(error).result);
        if (result.ok || result.reason !== "unknown") break;
      }
      for (const resolve of batch.active?.done ?? []) resolve(result);
      batch.active = undefined;
    }
    batch.job = undefined;
    if (!this.http.signal.aborted) {
      batch.idle = setTimeout(() => this.edits.delete(id), batch.limiter.retention);
      batch.idle.unref();
    }
  }

  private async editOnce(id: string, message: OutboundMessage): Promise<SendResult> {
    const type = this.store.sentType(id);
    if (type !== "interactive" && type !== "text" && type !== "post") {
      return failure("unsupported", "只能编辑本通道发送的飞书文本、富文本或卡片。");
    }
    if (message.attachments?.length) return failure("unsupported", "编辑飞书消息时不能更换附件。");
    const card = type === "interactive";
    if (!card && this.store.editCount(id) >= 20) return failure("unsupported", "这条飞书消息已编辑 20 次，请发一条新消息。");
    const update = card && !message.text.trim() && !message.presentation
      ? { ...message, presentation: { kind: "reply" as const } } : message;
    const rendered = type === "post" && !message.partial && !message.buttons?.length && !message.presentation
      ? postUpdate(message.text)
      : renderOutbound(update, { ...this.options.config, render: card ? "card" : "text" });
    if (rendered.length !== 1) return failure("unsupported", "编辑内容必须放得进一条飞书消息。");
    const [wire] = rendered;
    if (wire.msg_type !== type) {
      return failure("unsupported", "飞书不能把已发出的文本改成卡片，请发一条新消息。");
    }
    await this.http.request(card ? "PATCH" : "PUT", messagePath(id), {
      data: card ? { content: wire.content } : { ...wire },
    });
    if (!card) this.store.countEdit(id);
    return { ok: true, messageIds: [id] };
  }
}

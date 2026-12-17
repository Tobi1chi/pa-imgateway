import { setTimeout as delay } from "node:timers/promises";
import type { Options } from "./config.ts";
import { command, destination } from "./protocol.ts";
import { minute, type Store } from "./store.ts";
import type { SendResult } from "./types.ts";
import { authCodes, type Wire, WireError } from "./wire.ts";

export type Failure = Extract<SendResult, { ok: false }>;
export type AttemptResult = { ok: true } | (Failure & { code?: number; written?: boolean });

export function failure(reason: Failure["reason"], detail: string, retryAfterMs?: number): Failure {
  return { ok: false, reason, detail, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
}

export const stopped = () => failure("network", "企业微信通道尚未启动或正在停止。");

type Backoff = { until: number; interval: number };
const uploads = "uploads";

export class Delivery {
  store: Store;
  wire: Wire;
  options: Options;
  signal: AbortSignal;

  constructor(store: Store, wire: Wire, options: Options, signal: AbortSignal) {
    this.store = store;
    this.wire = wire;
    this.options = options;
    this.signal = signal;
  }

  async reserve(scope: string, intermediate = false, waitMax = this.options.timings.rateWaitMaxMs) {
    const { limits } = this.options;
    const perMinute = scope === uploads ? limits.uploadsPerMinute : limits.perMinute;
    const perHour = scope === uploads ? limits.uploadsPerHour : limits.perHour;
    const end = Date.now() + waitMax;
    while (!this.signal.aborted) {
      const backoff = this.store.get<Backoff>("backoff", scope);
      const cooldown = (backoff?.until ?? 0) - Date.now();
      const { wait, ticket } = cooldown > 0 ? { wait: cooldown, ticket: undefined }
        : this.store.reserve(scope, perMinute, perHour, intermediate);
      if (ticket !== undefined) return { ticket };
      if (wait > end - Date.now() || wait <= 0) return { failure: failure("rate-limited", "企业微信发送较频繁，请稍后再试。", wait) };
      try {
        await delay(wait, undefined, { signal: this.signal });
      } catch {
        break;
      }
    }
    return { failure: stopped() };
  }

  reject(error: unknown, conversation: string, upload = false): AttemptResult {
    if (!(error instanceof WireError)) throw error;
    const { code, message, written } = error;
    let result: Failure;
    if (code !== undefined && authCodes.has(code)) {
      result = failure("auth", message);
    } else if (code === 846607 && !upload && !this.store.get("seen", conversation)) {
      result = failure("window-closed", "这段会话还没给机器人发过消息，请先在企业微信里发一句。");
    } else if (code === 846607 || code === 45009 || code === 45033) {
      const scope = upload ? uploads : conversation;
      const prior = this.store.get<Backoff>("backoff", scope);
      const interval = Math.min(15 * minute, (prior?.interval ?? minute / 2) * 2);
      this.store.set("backoff", scope, { until: Date.now() + interval, interval });
      result = failure("rate-limited", message, interval);
    } else if (code === 846609 || (code === undefined && !written) || (upload && (code === -1 || code === undefined))) {
      result = failure("network", message);
    } else if (code === -1 || code === undefined) {
      result = failure("unknown", message);
    } else {
      result = failure("unsupported", message);
    }
    return { ...result, code, written };
  }

  async frame(conversation: string, body: unknown, settings: {
    cmd?: typeof command.welcome;
    reqId?: string;
    intermediate?: boolean;
    waitMax?: number;
    beforeWrite?: () => boolean;
    beforeSend?: () => void;
  } = {}): Promise<AttemptResult> {
    if (!this.wire.current?.ready) return this.reject(this.wire.unavailable(), conversation);
    const rate = await this.reserve(conversation, settings.intermediate, settings.waitMax);
    if (rate.failure) return rate.failure;
    if (this.signal.aborted) return stopped();
    const proactive = !settings.reqId;
    let result: AttemptResult;
    try {
      await this.wire.send(settings.cmd ?? (proactive ? command.send : command.reply),
        proactive ? { ...destination(conversation), ...(body as object) } : body, settings.reqId, settings.beforeWrite,
        () => {
          if (this.signal.aborted) throw this.wire.unavailable();
          settings.beforeSend?.();
        });
      if (this.signal.aborted) return stopped();
      this.store.delete("backoff", conversation);
      result = { ok: true };
    } catch (error) {
      if (this.signal.aborted) return stopped();
      result = this.reject(error, conversation);
      if (!result.ok && !result.written) this.store.refund(rate.ticket);
    }
    return result;
  }

  async upload(conversation: string, data: Buffer, type: Parameters<Wire["upload"]>[1], name: string) {
    if (!this.wire.current?.ready) {
      return { failure: this.reject(this.wire.unavailable(), conversation, true) as Failure };
    }
    const rate = await this.reserve(uploads);
    if (rate.failure) return { failure: rate.failure };
    if (this.signal.aborted) return { failure: stopped() };
    try {
      const result = await this.wire.upload(data, type, name);
      if (this.signal.aborted) return { failure: stopped() };
      this.store.delete("backoff", uploads);
      return { mediaId: result.media_id };
    } catch (error) {
      if (this.signal.aborted) return { failure: stopped() };
      const result = this.reject(error, conversation, true) as Failure & { written?: boolean };
      if (!result.written) this.store.refund(rate.ticket);
      return { failure: result };
    }
  }
}

export function publicResult(result: Failure): Failure {
  return failure(result.reason, result.detail, result.retryAfterMs);
}

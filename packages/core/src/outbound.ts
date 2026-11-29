import { randomBytes } from "node:crypto";
import { attachmentPayload, inspectAttachments, totalAttachmentBytes, variants, type AttachmentChoice } from "./attachment-delivery.ts";
import { splitMarkdown } from "./markdown.ts";
import { enqueue, NEVER, parse, routeOf, type Destination, type Job, type OutboxRow, type Receipt, type Route, type Store } from "./store.ts";
import type { Button, ChannelAdapter, ChannelStatus, HostConfig, OutboundMessage, SendResult, UserRecipient } from "./types.ts";

export interface ActiveAdapter {
  adapter: ChannelAdapter;
  state: ChannelStatus["state"];
}
type AttemptResult = "done" | "unsupported" | "retry";
interface Target extends Destination { at?: number; inboundSeq?: number }
type DeliveryResult = Awaited<ReturnType<UserRecipient["deliver"]>>;
interface LaneTask { urgent: boolean; seq: number; park(): boolean; run(): Promise<void> }
interface Lane { queue: LaneTask[]; active: boolean }
type Log = (level: "info" | "warn" | "error", msg: string) => void;
export const SEND_TIMEOUT_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export function retryDelay(config: HostConfig, attempts: number): number {
  return Math.max(1, Math.min(config.delivery.retryMaxMs, config.delivery.retryBaseMs * 2 ** Math.min(attempts, 30)));
}

export async function boundedSend(operation: () => Promise<SendResult>, signal: AbortSignal, timeoutMs = SEND_TIMEOUT_MS): Promise<SendResult> {
  const unknown = (): SendResult => ({ ok: false, reason: "unknown", detail: "发送结果未知" });
  if (signal.aborted) return unknown();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  let remaining = timeoutMs;
  // Node treats a timeout above its timer limit as 1 ms.
  const armTimeout = () => {
    const interval = Math.min(remaining, MAX_TIMER_MS);
    remaining -= interval;
    timeout = setTimeout(remaining > 0 ? armTimeout : abort, interval);
  };
  const interrupted = new Promise<SendResult>(resolve => {
    abort = () => resolve(unknown());
    signal.addEventListener("abort", abort, { once: true });
    armTimeout();
  });
  try {
    return await Promise.race([Promise.resolve().then(() => signal.aborted ? unknown() : operation()), interrupted]);
  } catch {
    return unknown();
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

export class Outbound {
  readonly running = new Map<string, Promise<void>>();
  private readonly lanes = new Map<string, Lane>();
  private orderTimer?: ReturnType<typeof setTimeout>;
  readonly store: Store;
  readonly config: HostConfig;
  readonly adapters: Map<string, ActiveAdapter>;
  readonly now: () => number;
  readonly signal: AbortSignal;
  readonly log: Log;
  readonly wake: () => void;
  constructor(
    store: Store,
    config: HostConfig,
    adapters: Map<string, ActiveAdapter>,
    now: () => number,
    signal: AbortSignal,
    log: Log,
    wake: () => void,
  ) {
    this.store = store;
    this.config = config;
    this.adapters = adapters;
    this.now = now;
    this.signal = signal;
    this.log = log;
    this.wake = wake;
  }

  result(key: string): DeliveryResult {
    const row = this.store.get<OutboxRow>("SELECT * FROM outbox WHERE key=?", key);
    if (row?.state === "sent") return { delivered: true, channel: row.channel ?? undefined };
    return { delivered: false, reason: row?.state === "uncertain" || row?.state === "failed" ? row.state : "queued" };
  }

  recover() {
    for (const row of this.store.all<OutboxRow>("SELECT * FROM outbox WHERE state='sending'")) {
      const job = parse<Job>(row.payload);
      if (job.edit && !job.edit.fallback) {
        this.store.run("UPDATE outbox SET state='queued',due=? WHERE key=?", this.now(), row.key);
      } else {
        this.noteFailure(row.key);
        this.lockAttachments(row, job);
        if (this.unknown(row, job) === "continue") {
          if (row.idempotent) this.store.run("UPDATE outbox SET state='queued',due=? WHERE key=?", this.now(), row.key);
          else this.markAmbiguous(row, this.now());
        }
      }
    }
    this.store.run(`UPDATE outbox SET state='cancelled',finishedAt=? WHERE state='queued'
      AND json_extract(payload,'$.ephemeral')=1`, this.now());
  }

  seen(route: Route): { at: number; inboundSeq: number } | undefined {
    return this.store.get(`SELECT s.at,s.inboundSeq FROM seen s JOIN binding b USING(channel,account,senderId)
      WHERE s.channel=? AND s.account=? AND s.conversation=? ORDER BY s.inboundSeq DESC LIMIT 1`,
    route.channel, route.account, route.conversation);
  }

  window(entry: ActiveAdapter, target: Target) {
    const policy = entry.adapter.capabilities.proactive;
    if (policy.mode !== "window") return true;
    const at = target.at ?? this.seen(target)?.at;
    return at !== undefined && this.now() - at <= (policy.windowHours ?? 0) * 3_600_000;
  }

  candidates(job: Job): Target[] {
    const seen = this.store.all<Target>(`SELECT s.channel,s.account,s.conversation,s.at,s.inboundSeq,s.isGroup
      FROM seen s JOIN binding b USING(channel,account,senderId) ORDER BY s.inboundSeq DESC`);
    const recent = new Map<string, number>();
    for (const target of seen) if (!recent.has(target.channel)) recent.set(target.channel, target.inboundSeq!);
    const matching = seen.filter(target => {
      const configured = this.config.delivery.target;
      const conversation = configured === "dm" ? undefined : configured[target.channel];
      return conversation === undefined ? !target.isGroup : target.conversation === conversation;
    });
    const channelOrder = this.config.delivery.channelOrder ?? [];
    const rank = (channel: string) => channelOrder.includes(channel) ? channelOrder.indexOf(channel) : Infinity;
    matching.sort((a, b) =>
      Number(b.channel === job.preferChannel) - Number(a.channel === job.preferChannel)
      || rank(a.channel) - rank(b.channel) || recent.get(b.channel)! - recent.get(a.channel)!
      || (b.inboundSeq ?? 0) - (a.inboundSeq ?? 0));
    if (job.direct) return [job.destination!];
    const origin = job.destination;
    if (!origin || !this.seen(origin)) return matching;
    if (!job.preferChannel || job.preferChannel === origin.channel) return [origin, ...matching];
    return [...matching.filter(t => t.channel === job.preferChannel), origin, ...matching];
  }

  targets(job: Job, pinned?: Route, offline = false): Target[] {
    const candidates = this.candidates(job);
    if (pinned && (job.direct || this.seen(pinned))) {
      const destination = job.destination;
      candidates.unshift(destination && sameRoute(destination, pinned) ? destination : pinned);
    }
    const used = new Set<string>();
    return candidates.filter(target => {
      const entry = this.adapters.get(target.channel);
      if (!entry || (entry.state === "connected") === offline || used.has(target.channel)) return false;
      if (!job.edit && (job.text || job.buttons?.length) && !entry.adapter.capabilities.outbound.includes("text")) return false;
      if (!job.bypassWindow && (!job.edit || job.edit.fallback) && !this.window(entry, target)) return false;
      used.add(target.channel);
      return true;
    });
  }

  receipt(route: Route, messageId: string): Receipt | undefined {
    return this.store.get("SELECT * FROM receipt WHERE channel=? AND account=? AND conversation=? AND messageId=?",
      route.channel, route.account, route.conversation, messageId);
  }

  private unknown(row: OutboxRow, job: Job): "hold" | "retry" | "continue" {
    if (row.idempotent && !job.urgent && this.config.delivery.onUnknown === "hold") {
      this.store.run("UPDATE outbox SET state='queued',due=?,attempts=attempts+1,pinned=? WHERE key=?",
        this.now() + retryDelay(this.config, row.attempts), row.route, row.key);
      return "retry";
    }
    if (job.urgent || this.config.delivery.onUnknown === "switch") return "continue";
    this.store.run("UPDATE outbox SET state='uncertain',pinned=NULL WHERE key=?", row.key);
    return "hold";
  }

  schedule() {
    if (this.signal.aborted) return;
    const due = this.store.all<OutboxRow>(
      `SELECT o.* FROM outbox o WHERE o.state='queued' AND o.due<=?
        AND (json_extract(o.payload,'$.afterKey') IS NULL OR EXISTS (SELECT 1 FROM outbox prior
          WHERE prior.key=json_extract(o.payload,'$.afterKey') AND prior.state='sent'))
        ORDER BY o.urgent DESC,COALESCE(o.orderSeq,o.seq),o.seq`, this.now());
    for (const row of due) {
      if (this.running.has(row.key) || (row.waitRoute && this.orderBarrier(row, row.waitRoute))) continue;
      const work = this.attempt(row).catch(() => this.log("error", "处理待发消息时 SQLite 出错")).finally(() => {
        this.running.delete(row.key);
        this.wake();
      });
      this.running.set(row.key, work);
    }
    this.armOrderTimer();
  }

  stop() {
    clearTimeout(this.orderTimer);
  }

  private armOrderTimer() {
    this.stop();
    const now = this.now();
    const hold = this.config.delivery.orderHoldMs;
    const timer = this.store.get<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
      SELECT due AS at FROM outbox WHERE state='queued' AND pinned IS NOT NULL AND due>?
      UNION ALL
      SELECT retrySince+? FROM outbox WHERE state='queued' AND pinned IS NOT NULL AND urgent=0 AND retrySince>?
    )`, now, hold, now - hold)?.at;
    if (timer != null) {
      this.orderTimer = setTimeout(this.wake, Math.min(MAX_TIMER_MS, Math.max(1, timer - now)));
      this.orderTimer.unref();
    }
  }

  private noteFailure(key: string) {
    this.store.run("UPDATE outbox SET retrySince=? WHERE key=? AND retrySince IS NULL", this.now(), key);
  }

  private orderBarrier(row: OutboxRow, route: string): boolean {
    const seq = row.orderSeq ?? row.seq;
    const now = this.now();
    const hold = this.config.delivery.orderHoldMs;
    if (hold > 0 && this.store.get(`SELECT 1 FROM outbox h
      WHERE h.state IN ('queued','sending') AND h.urgent=0 AND h.pinned IS NOT NULL AND h.pinned=? AND h.retrySince>?
        AND COALESCE(h.orderSeq,h.seq)<? LIMIT 1`, route, now - hold, seq)) return true;
    return !!this.store.get(`SELECT 1 FROM outbox part
      WHERE part.state IN ('queued','sending') AND part.urgent=0 AND part.partRoute IS NOT NULL AND part.partRoute=? AND part.orderSeq<?
        AND part.due<=? AND EXISTS(SELECT 1 FROM outbox prior
          WHERE prior.key=json_extract(part.payload,'$.afterKey') AND prior.state='sent') LIMIT 1`,
    route, seq, now);
  }

  private waitBehindEarlier(row: OutboxRow, job: Job, target: Route): boolean {
    if (job.urgent || (job.direct && job.pairCode)) return false;
    const route = JSON.stringify(routeOf(target));
    if (!this.orderBarrier(row, route)) return false;
    if (job.ephemeral) this.store.finishOutbox(row.key, "cancelled", this.now());
    else this.store.run("UPDATE outbox SET waitRoute=? WHERE key=? AND state='queued'", route, row.key);
    return true;
  }

  private tryRoute(row: OutboxRow, job: Job, target: Target, ambiguous: Route[], choice?: AttachmentChoice): Promise<AttemptResult> {
    const edit = job.edit && !job.edit.fallback && job.destination && sameRoute(job.destination, target);
    const park = () => !edit && this.waitBehindEarlier(row, job, target) ? "done" as const : undefined;
    if (park()) return Promise.resolve("done");
    return this.inLane(target, job.urgent, row.orderSeq ?? row.seq,
      () => this.tryTarget(row, job, target, ambiguous, choice), park);
  }

  inLane<T>(target: Route, urgent: boolean, seq: number, operation: () => Promise<T>, parked?: () => T | undefined): Promise<T> {
    const key = JSON.stringify([target.channel, target.account, target.conversation]);
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { queue: [], active: false };
      this.lanes.set(key, lane);
    }
    const result = Promise.withResolvers<T>();
    lane.queue.push({
      urgent, seq,
      park() {
        if (!parked) return false;
        try {
          const value = parked();
          if (value === undefined) return false;
          result.resolve(value);
        } catch (error) {
          result.reject(error);
        }
        return true;
      },
      async run() {
        try { result.resolve(await operation()); }
        catch (error) { result.reject(error); }
      },
    });
    if (!lane.active) {
      lane.active = true;
      const current = lane;
      queueMicrotask(async () => {
        while (current.queue.length) {
          if (!this.signal.aborted) current.queue = current.queue.filter(task => !task.park());
          if (!current.queue.length) break;
          current.queue.sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.seq - b.seq);
          await current.queue.shift()!.run();
        }
        this.lanes.delete(key);
      });
    }
    return result.promise;
  }

  private prepare(job: Job, target: Target, entry: ActiveAdapter, choice?: AttachmentChoice): { outbound: OutboundMessage; token: string | null } {
    const { topic } = job;
    const anchor = topic !== undefined && this.config.topics !== "off"
      ? this.store.get<{ messageId: string }>("SELECT messageId FROM topic WHERE channel=? AND account=? AND conversation=? AND topic=?",
        target.channel, target.account, target.conversation, topic)?.messageId
      : undefined;
    const payload = choice ? attachmentPayload(job.key, job.text, job.attachments!, choice) : job;
    const outbound: OutboundMessage = {
      key: payload.key, conversation: target.conversation, text: payload.text,
      ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
      ...(job.presentation ? { presentation: job.presentation } : {}),
      ...(topic !== undefined ? { topic } : {}),
      ...(job.partial ? { partial: true } : {}),
    };
    const replyTo = target.replyTo ?? anchor;
    if (replyTo) outbound.replyTo = replyTo;
    if (anchor && this.config.topics === "thread" && entry.adapter.capabilities.threads) outbound.inThread = true;
    if (!job.buttons?.length) return { outbound, token: null };
    const existing = this.store.get<{ token: string; outbound: string }>(
      "SELECT token,outbound FROM token WHERE key=? AND channel=? AND account=? AND conversation=?",
      job.key, target.channel, target.account, target.conversation);
    if (existing) {
      outbound.buttons = parse<OutboundMessage>(existing.outbound).buttons;
      return { outbound, token: existing.token };
    }
    const token = randomBytes(6).toString("base64url");
    outbound.buttons = encodeButtons(token, job.buttons);
    this.store.run("INSERT INTO token VALUES (?, ?, ?, ?, ?, ?)", token, job.key,
      target.channel, target.account, target.conversation, JSON.stringify(outbound));
    return { outbound, token };
  }

  private async attempt(row: OutboxRow): Promise<void> {
    const job = parse<Job>(row.payload);
    const pinned = row.pinned ? parse<Route>(row.pinned) : undefined;
    const reserved = pinned ?? (row.waitRoute ? parse<Route>(row.waitRoute) : undefined);
    const candidates = this.targets(job, reserved);
    const targets = pinned && row.idempotent ? candidates.filter(target => sameRoute(pinned, target)) : candidates;
    const ambiguous = parse<Route[]>(row.ambiguous);
    if (pinned && row.idempotent && (!targets.some(target => sameRoute(pinned, target))
      || !this.adapters.get(pinned.channel)?.adapter.capabilities.idempotentSend)) {
      this.postpone(row, row.pinned);
      return;
    }
    if (job.attachments?.length && !job.edit) {
      await this.attemptAttachments(row, job, targets, ambiguous);
      return;
    }
    let unsupported = 0;
    let retry = false;
    for (const target of targets) {
      if (this.signal.aborted) return;
      if (ambiguous.some(route => sameRoute(route, target))) continue;
      const result = await this.tryRoute(row, job, target, ambiguous);
      if (result === "done") return;
      if (result === "unsupported") unsupported++;
      else retry = true;
    }
    this.completeRound(row, !!unsupported && !retry && !job.buttons?.length && !ambiguous.length);
  }

  private async attemptAttachments(row: OutboxRow, job: Job, targets: Target[], ambiguous: Route[]) {
    const attachments = job.attachments!;
    const delivery = job.attachmentDelivery ??= {};
    const { files, missing } = delivery.locked ? { files: [], missing: delivery.locked.missing } : inspectAttachments(attachments);
    const rejected = new Set(delivery.rejected);
    const supports = (target: Route, index: number) =>
      this.adapters.get(target.channel)?.adapter.capabilities.outbound.includes(attachments[index].kind);
    const plans = targets.flatMap(target => {
      const usable = files.filter(file => supports(target, file.index));
      const choices = delivery.locked ? [delivery.locked.kept] : variants(usable);
      const text = this.adapters.get(target.channel)!.adapter.capabilities.outbound.includes("text");
      return choices.filter(kept => kept.every(index => supports(target, index)) && (text || kept.length === attachments.length))
        .map(kept => ({ target, choice: { kept, missing } }));
    }).sort((a, b) => b.choice.kept.length - a.choice.kept.length);

    const deferred = new Map<string, number[]>();
    let unsupportedText = false;
    let retry = false;
    for (const { target, choice } of plans) {
      if (this.signal.aborted) return;
      if (ambiguous.some(route => sameRoute(route, target))) continue;
      if (delivery.locked && !sameChoice(delivery.locked, choice)) continue;
      const route = JSON.stringify(routeOf(target));
      const variant = JSON.stringify([route, choice.kept]);
      if (rejected.has(variant) || deferred.has(route)) continue;
      if (!delivery.locked && !job.urgent && this.config.delivery.attachmentWaitMs > 0
        && files.some(file => !choice.kept.includes(file.index))
        && (this.targets(job, undefined, true).some(offline => files.some(file =>
          !choice.kept.includes(file.index) && supports(offline, file.index)))
          || [...deferred.values()].some(kept => kept.some(index => !choice.kept.includes(index))))) {
        delivery.waitUntil ??= this.now() + this.config.delivery.attachmentWaitMs;
        if (delivery.waitUntil > this.now()) {
          this.store.run("UPDATE outbox SET payload=?,due=?,pinned=NULL WHERE key=? AND state='queued'",
            JSON.stringify(job), delivery.waitUntil, row.key);
          return;
        }
      }
      const result = await this.tryRoute(row, job, target, ambiguous, choice);
      if (result === "done") return;
      if (result === "retry") {
        retry = true;
        deferred.set(route, choice.kept);
      }
      if (result === "unsupported") {
        if (!choice.kept.length) unsupportedText = true;
        else {
          rejected.add(variant);
          delivery.rejected = [...rejected];
          this.store.run("UPDATE outbox SET payload=? WHERE key=? AND state='queued'", JSON.stringify(job), row.key);
        }
      }
    }
    this.completeRound(row, unsupportedText && !retry && !job.buttons?.length && !delivery.locked);
  }

  private lockAttachments(row: OutboxRow, job: Job) {
    if (!job.attachments?.length) return;
    const delivery = job.attachmentDelivery ??= {};
    if (delivery.locked) return;
    delivery.locked = row.sendChoice ? parse<AttachmentChoice>(row.sendChoice)
      : { kept: job.attachments.map((_, index) => index), missing: [] };
    this.store.run("UPDATE outbox SET payload=? WHERE key=?", JSON.stringify(job), row.key);
  }

  private completeRound(row: OutboxRow, unsupported: boolean) {
    if (unsupported) {
      const attempts = row.unsupportedAttempts + 1;
      if (attempts >= this.config.delivery.unsupportedMaxAttempts) {
        this.store.run(`UPDATE outbox SET state='failed',finishedAt=?,attempts=attempts+1,unsupportedAttempts=?,pinned=NULL,failureDetail=?
          WHERE key=? AND state='queued'`, this.now(), attempts,
        `通道返回 unsupported，纯文字已尝试 ${attempts} 轮。可手动重试。`, row.key);
        return;
      }
      this.store.run("UPDATE outbox SET unsupportedAttempts=? WHERE key=? AND state='queued'", attempts, row.key);
    }
    this.postpone(row, row.idempotent ? row.pinned : null);
  }

  private async tryTarget(row: OutboxRow, job: Job, target: Target, ambiguous: Route[], choice?: AttachmentChoice): Promise<AttemptResult> {
    if (this.signal.aborted || (job.approval && !this.approvalPending(job.approval))) return "done";
    // A click may confirm that an ambiguous send arrived while its fallback waited for this lane.
    if (!this.store.get("SELECT 1 FROM outbox WHERE key=? AND state='queued'", row.key)) return "done";
    const entry = this.adapters.get(target.channel);
    if (entry?.state !== "connected" || (!job.bypassWindow && (!job.edit || job.edit.fallback) && !this.window(entry, target))) return "retry";
    if (job.edit && !job.edit.fallback && job.destination && sameRoute(job.destination, target)) {
      if (await this.tryEdit(row, job, target, entry, job.edit.messageId)) return "done";
    } else if (job.edit && job.edit.fallback === undefined) {
      return "retry";
    } else if (job.edit?.fallback === false) {
      job.edit.fallback = true;
      this.store.run("UPDATE outbox SET payload=? WHERE key=?", JSON.stringify(job), row.key);
    }
    if (this.waitBehindEarlier(row, job, target)) return "done";
    const route = JSON.stringify(routeOf(target));
    const pinnedUnknown = !!row.idempotent && row.pinned === route;
    const idempotent = !!entry.adapter.capabilities.idempotentSend;
    const { outbound, token } = this.store.transaction(() => {
      const prepared = this.prepare(job, target, entry, choice);
      if (prepared.token) {
        this.store.run("UPDATE token SET outbound=? WHERE token=?", JSON.stringify(prepared.outbound), prepared.token);
      }
      this.store.setSending(row.key, target, idempotent, choice);
      return prepared;
    });
    row = { ...row, channel: target.channel, route, idempotent: Number(idempotent),
      sendChoice: choice ? JSON.stringify(choice) : null };
    const rest = job.presentation?.kind === "reply" && !job.ephemeral
      ? splitMarkdown(outbound.text, entry.adapter.capabilities.maxTextLength) : [];
    outbound.text = rest.shift() ?? outbound.text;
    const send = () => {
      const { sendTimeoutMs, minUploadBytesPerSecond } = this.config.delivery;
      const uploadMs = outbound.attachments?.length
        ? Math.ceil(totalAttachmentBytes(outbound.attachments) * 1000 / minUploadBytesPerSecond)
        : 0;
      return boundedSend(() => entry.adapter.send(outbound), this.signal, sendTimeoutMs + uploadMs);
    };
    let result = await send();
    if (!result.ok && (result.reason === "network" || result.reason === "auth") && job.retryFirst
      && job.destination && sameRoute(job.destination, target) && !this.signal.aborted) {
      this.noteFailure(row.key);
      job.retryFirst = false;
      this.store.run("UPDATE outbox SET payload=? WHERE key=?", JSON.stringify(job), row.key);
      result = await send();
    }
    if (result.ok) {
      this.sent(row, target, outbound, result.messageIds, token, rest);
      return "done";
    }
    const observed = this.store.get<{ messageId: string }>(`SELECT messageId FROM receipt WHERE key=? AND channel=?
      AND account=? AND conversation=? LIMIT 1`, row.key, target.channel, target.account, target.conversation);
    if (observed) {
      this.sent(row, target, outbound, [observed.messageId], token, rest);
      return "done";
    }
    if (job.approval && !this.approvalPending(job.approval)) return "done";
    if (this.signal.aborted) return "done";
    if (job.ephemeral) {
      this.store.finishOutbox(row.key, "cancelled", this.now());
      return "done";
    }
    this.noteFailure(row.key);
    if (pinnedUnknown && result.reason !== "unknown" && result.reason !== "unsupported") {
      const delay = result.reason === "rate-limited" ? result.retryAfterMs : undefined;
      this.store.run("UPDATE outbox SET state='queued',due=?,pinned=?,attempts=attempts+1 WHERE key=?",
        this.now() + Math.max(1, delay ?? retryDelay(this.config, row.attempts)), route, row.key);
      return "done";
    }
    if (result.reason === "unknown") {
      this.lockAttachments(row, job);
      if (this.unknown(row, job) !== "continue") return "done";
      if (row.idempotent) {
        this.store.run("UPDATE outbox SET state='queued',due=?,route=NULL,pinned=NULL WHERE key=?", NEVER, row.key);
        return "retry";
      }
      // Keep the ambiguous route off future attempts even if every fallback fails.
      ambiguous.push(routeOf(target));
      row = { ...row, ambiguous: JSON.stringify(ambiguous) };
      this.markAmbiguous(row, NEVER, false);
    } else if (result.reason === "rate-limited" && !job.urgent && result.retryAfterMs !== undefined
      && result.retryAfterMs <= this.config.delivery.switchAfterMs) {
      this.store.run("UPDATE outbox SET state='queued',due=?,pinned=?,idempotent=0,attempts=attempts+1 WHERE key=?",
        this.now() + Math.max(1, result.retryAfterMs), route, row.key);
      return "done";
    } else if (result.reason === "unsupported") {
      if (pinnedUnknown) {
        this.store.run("UPDATE outbox SET state='uncertain',pinned=NULL WHERE key=?", row.key);
        return "done";
      }
      this.store.run("UPDATE outbox SET state='queued',route=NULL,pinned=NULL,idempotent=0 WHERE key=?", row.key);
      return "unsupported";
    } else {
      this.log("warn", `通道 ${target.channel} 发送失败（${result.reason}）`);
      this.store.run("UPDATE outbox SET state='queued',route=NULL,pinned=NULL,idempotent=0 WHERE key=?", row.key);
    }
    return "retry";
  }

  private markAmbiguous(row: OutboxRow, due: number, append = true) {
    const routes = parse<Route[]>(row.ambiguous);
    if (append && row.route) routes.push(parse<Route>(row.route));
    this.store.run("UPDATE outbox SET state='queued',due=?,ambiguous=?,pinned=NULL,idempotent=0 WHERE key=?",
      due, JSON.stringify(routes), row.key);
  }

  private postpone(row: OutboxRow, pinned: string | null = null) {
    const job = parse<Job>(row.payload);
    this.store.run(`UPDATE outbox SET state=?,due=?,attempts=attempts+1,pinned=? WHERE key=? AND state IN ('queued','sending')`,
      job.ephemeral ? "cancelled" : "queued", this.now() + retryDelay(this.config, row.attempts), pinned, row.key);
    if (job.ephemeral) this.store.finishOutbox(row.key, "cancelled", this.now());
  }

  private approvalPending(id: string) {
    return !!this.store.get("SELECT 1 FROM approval WHERE id=? AND state='pending' AND deadline>?", id, this.now());
  }

  private async tryEdit(row: OutboxRow, job: Job, target: Target, entry: ActiveAdapter, messageId: string) {
    const edit = entry.adapter.edit;
    const editState = job.edit!;
    const text = editState.suffix
      ? job.text.slice(0, Math.max(0, entry.adapter.capabilities.maxTextLength - editState.suffix.length)) + editState.suffix
      : job.text;
    const fragments = editState.fallback === undefined || job.presentation?.kind === "approval" ? [text] : splitMarkdown(text, entry.adapter.capabilities.maxTextLength);
    const outbound: OutboundMessage = { key: `${job.key}:edit`, conversation: target.conversation,
      text: fragments[0] ?? "", presentation: job.presentation, buttons: [] };
    if (edit && entry.adapter.capabilities.edit) {
      this.store.run("UPDATE outbox SET state='sending',channel=?,route=? WHERE key=?",
        target.channel, JSON.stringify(routeOf(target)), row.key);
      for (let attempt = 0; attempt < (editState.fallback === undefined || editState.timeoutMs ? 1 : 2); attempt++) {
        if (this.signal.aborted) return true;
        const result = await boundedSend(() => edit.call(entry.adapter, target.conversation, messageId, outbound), this.signal, editState.timeoutMs ?? this.config.delivery.sendTimeoutMs);
        if (result.ok) {
          this.store.transaction(() => {
            this.store.finishOutbox(row.key, "sent", this.now(), target.channel);
            this.store.run("UPDATE channel_status SET lastOutboundAt=? WHERE id=?", this.now(), target.channel);
            if (job.presentation?.kind === "reply") {
              this.store.run("UPDATE receipt SET key=?,outbound=? WHERE channel=? AND account=? AND conversation=? AND messageId=?",
                job.key, JSON.stringify(outbound), target.channel, target.account, target.conversation, messageId);
            }
            this.appendReplyParts(row, job, target, fragments.slice(1));
          });
          return true;
        }
      }
      this.log("warn", `通道 ${target.channel} 更新消息失败`);
    }
    if (this.signal.aborted) return true;
    if (editState.fallback === undefined) {
      this.store.finishOutbox(row.key, "cancelled", this.now());
      return true;
    }
    job.edit = { ...editState, fallback: true };
    if (editState.notice) {
      job.text = editState.notice;
      job.presentation = { kind: "notice", tone: job.presentation?.tone };
    }
    this.store.run("UPDATE outbox SET payload=?,state='queued' WHERE key=?", JSON.stringify(job), row.key);
    return false;
  }

  private appendReplyParts(row: OutboxRow, job: Job, target: Target, rest: string[]) {
    if (!rest.length) return;
    this.store.run(`UPDATE outbox SET payload=json_set(payload,'$.afterKey',?)
      WHERE state='queued' AND json_extract(payload,'$.afterKey')=?`, `${job.key}:rest:${rest.length}`, job.key);
    let afterKey = job.key;
    const receiptKey = job.receiptKey ?? job.key;
    for (const [index, text] of rest.entries()) {
      const key = `${job.key}:rest:${index + 1}`;
      enqueue(this.store, { key, afterKey, text, urgent: job.urgent, retryFirst: true, receiptKey,
        destination: routeOf(target), presentation: job.presentation }, this.now(), { seq: row.orderSeq ?? row.seq, route: target });
      afterKey = key;
    }
  }

  private sent(row: OutboxRow, target: Target, outbound: OutboundMessage, ids: string[], token: string | null, rest: string[]) {
    this.store.transaction(() => {
      const { key } = row;
      const job = parse<Job>(row.payload);
      const receiptKey = job.receiptKey ?? key;
      this.store.finishOutbox(key, "sent", this.now(), target.channel);
      for (const id of ids) {
        this.store.run("INSERT OR REPLACE INTO receipt VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          receiptKey, target.channel, target.account, target.conversation, id, outbound.topic ?? null, JSON.stringify(outbound), token);
      }
      if (outbound.topic !== undefined && ids[0]) {
        this.store.run("INSERT OR IGNORE INTO topic VALUES (?, ?, ?, ?, ?)",
          target.channel, target.account, target.conversation, outbound.topic, ids[0]);
      }
      this.store.run("UPDATE channel_status SET lastOutboundAt=? WHERE id=?", this.now(), target.channel);
      this.appendReplyParts(row, job, target, rest);
    });
  }
}

function sameChoice(a: AttachmentChoice, b: AttachmentChoice) {
  return a.kept.join(".") === b.kept.join(".") && a.missing.join(".") === b.missing.join(".");
}

function sameRoute(a: Route, b: Route) {
  return a.channel === b.channel && a.account === b.account && a.conversation === b.conversation;
}

function encodeButtons(token: string, buttons: Button[]): Button[] {
  const fits = (id: string) => /^[\x20-\x7E]{1,31}$/.test(id);
  const used = new Set(buttons.filter(button => fits(button.id)).map(button => button.id));
  let index = 0;
  return buttons.map(button => {
    if (fits(button.id)) return { ...button, id: `${token}.${button.id}` };
    let short: string;
    do { short = String(++index); } while (used.has(short));
    used.add(short);
    return { ...button, id: `${token}.${short}` };
  });
}

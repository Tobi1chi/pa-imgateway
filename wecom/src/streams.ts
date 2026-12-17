import type { Options } from "./config.ts";
import { type Delivery, failure, publicResult, stopped, type AttemptResult } from "./delivery.ts";
import { messageError, type Outbox, outboundId, passiveTarget, sendPlanId, type Plan } from "./outbox.ts";
import { destination, streamBody } from "./protocol.ts";
import { day, type Store, type ReplyTarget } from "./store.ts";
import { partialText } from "./text.ts";
import type { OutboundMessage, SendResult } from "./types.ts";
import { passiveRejections } from "./wire.ts";
import { Serial } from "./serial.ts";

interface Stream {
  id: string;
  conversation: string;
  target: ReplyTarget;
  text: string;
  confirmed: boolean;
  lastAt: number;
  deadline: number;
  expires: number;
  phase: "open" | "expired" | "final";
  owner: string | null;
  placeholder: boolean;
  planId?: string;
  finalInput?: string;
}

interface PartialReceipt { id: string; state: "sending" | "sent" | "unknown" }

const expiredNote = "还在处理，结果出来后单独发给你。";
const stoppedNote = "我重启一下，结果稍后单独发给你。";
const ok = (id: string): SendResult => ({ ok: true, messageIds: [id] });

function finalInput(m: OutboundMessage) {
  return JSON.stringify([m.text, m.attachments ?? [], m.buttons ?? [], m.presentation?.title ?? null]);
}

export class Streams {
  outbox: Outbox;
  delivery: Delivery;
  store: Store;
  options: Options;
  serial = new Serial();
  deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  updates = new Map<string, ReturnType<typeof setTimeout>>();
  stopping = false;

  constructor(outbox: Outbox, delivery: Delivery, store: Store, options: Options) {
    this.outbox = outbox;
    this.delivery = delivery;
    this.store = store;
    this.options = options;
  }

  get(id: string) {
    return this.store.get<Stream>("stream", id);
  }

  active(conversation: string) {
    const id = this.store.get<string>("active-stream", conversation);
    const stream = id ? this.get(id) : undefined;
    return stream?.phase === "open" ? stream : undefined;
  }

  save(stream: Stream) {
    this.store.set("stream", stream.id, stream);
  }

  restore() {
    for (const stream of this.store.list<Stream>("stream")) {
      if (stream.phase === "open") this.scheduleDeadline(stream);
    }
  }

  async send(m: OutboundMessage): Promise<SendResult> {
    if (this.stopping) return stopped();
    const id = sendPlanId(m);
    const prior = this.outbox.get(id);
    if (prior) {
      if (m.partial) return failure("unsupported", "这条消息已有定稿。");
      return this.deliver(prior);
    }
    const error = messageError(m);
    if (error) return error;

    let active = this.active(m.conversation);
    if (active && active.deadline <= Date.now()) {
      await this.expire(active, expiredNote);
      if (this.stopping) return stopped();
      active = undefined;
    }
    const canClaim = m.partial || !m.presentation || m.presentation.kind === "reply";
    const stream = active && !active.planId && (active.owner === id || (active.owner === null && canClaim))
      ? active : undefined;

    if (m.partial) {
      const receipt = this.store.get<PartialReceipt>("partial-key", id);
      if (receipt && receipt.state !== "sent") return failure("unknown", "上一回流式发送没有收到确认。");
      const target = !active ? this.store.findReply(m.conversation, m.replyTo) ?? this.store.findReply(m.conversation) : undefined;
      const beforeWrite = (idOfStream: string) => {
        this.store.set("partial-key", id, { id: idOfStream, state: "sending" } satisfies PartialReceipt);
      };
      let result: SendResult;
      if (stream) {
        stream.owner = id;
        result = await this.partial(stream, m.text, beforeWrite);
      } else if (!receipt && target) {
        result = await this.open(target, m.text, id, beforeWrite);
      } else {
        return failure("unsupported", "这条消息当前不能使用流式回复。");
      }
      if (this.stopping) return stopped();
      if (result.ok) this.store.set("partial-key", id, { id: result.messageIds[0], state: "sent" } satisfies PartialReceipt);
      else if (result.reason === "unknown") {
        const sent = this.store.get<PartialReceipt>("partial-key", id);
        if (sent) this.store.set("partial-key", id, { ...sent, state: "unknown" });
      } else if (receipt) this.store.set("partial-key", id, receipt);
      else this.store.delete("partial-key", id);
      return result;
    }

    return this.makePlan(id, m, stream);
  }

  async edit(conversation: string, id: string, m: OutboundMessage): Promise<SendResult> {
    if (this.stopping) return stopped();
    const stream = this.get(id);
    if (!stream || stream.conversation !== conversation) return failure("unsupported", "找不到这条流式回复。");
    if (stream.phase === "open" && stream.deadline <= Date.now()) await this.expire(stream, expiredNote);
    if (this.stopping) return stopped();
    if (m.partial) {
      if (stream.phase !== "open") return ok(stream.id);
      if (stream.planId) return failure("unsupported", "这条流式回复已有待发送的定稿。");
      return this.partial(stream, m.text);
    }
    const message = { ...m, conversation, replyTo: undefined };
    const existing = stream.planId && this.outbox.get(stream.planId);
    if (existing) {
      if (stream.finalInput === finalInput(m)) return this.deliver(existing, true, stream);
      if (existing.stages.some(stage => stage.state)) return failure("unsupported", "这条流式回复已有定稿。");
      return this.makePlan(existing.id, { ...message, key: existing.key }, stream, true);
    }
    if (stream.phase === "final") return failure("unsupported", "这条流式回复已经定稿。");
    return this.makePlan(JSON.stringify(["edit", id]), message, stream, true);
  }

  async makePlan(id: string, m: OutboundMessage, stream?: Stream, retryStream = false): Promise<SendResult> {
    const passive = stream?.phase === "open" ? passiveTarget(stream.target, stream.id, true, stream.expires) : undefined;
    const plan = await this.outbox.prepare(id, m, passive);
    if (this.stopping) return stopped();
    if ("ok" in plan) return plan;
    this.store.transaction(() => {
      this.outbox.save(plan);
      if (stream) {
        stream.planId = id;
        stream.finalInput = finalInput(m);
        this.save(stream);
        this.store.set("plan-stream", plan.id, stream.id);
      }
    });
    if (stream) this.clearUpdate(stream.id);
    return this.deliver(plan, retryStream, stream);
  }

  async deliver(plan: Plan, retryStream = false, existing?: Stream): Promise<SendResult> {
    const linked = this.store.get<string>("plan-stream", plan.id);
    const stream = existing ?? (linked && this.get(linked));
    const result = await this.outbox.deliver(plan, retryStream);
    if (this.stopping || !stream || stream.phase !== "open") return result;
    const first = plan.stages[0];
    if (first?.state || (first?.kind === "text" && !first.passive)) {
      stream.phase = "final";
      this.close(stream);
    }
    return result;
  }

  async typing(conversation: string) {
    if (this.stopping || !destination(conversation) || this.active(conversation)) return;
    const target = this.store.findReply(conversation);
    if (target) await this.open(target, this.options.typingText);
  }

  async open(target: ReplyTarget, text: string, owner: string | null = null, onWrite?: (id: string) => void): Promise<SendResult> {
    const id = outboundId();
    const now = Date.now();
    const expires = Math.min(now + 10 * 60_000, target.received + day);
    const stream: Stream = {
      id, conversation: target.conversation, target, text, confirmed: false, lastAt: now, phase: "open",
      deadline: Math.min(now + this.options.timings.streamDeadlineMs, expires - 50),
      expires, owner, placeholder: owner === null,
    };
    const result = await this.delivery.frame(stream.conversation, streamBody(id, false, partialText(text)), {
      reqId: target.reqId, intermediate: true, waitMax: 0,
      beforeSend: () => this.store.transaction(() => {
        this.store.useReply(target.id, true);
        this.save(stream);
        this.store.set("active-stream", stream.conversation, stream.id);
        onWrite?.(stream.id);
      }),
      beforeWrite: () => !this.stopping && Date.now() < stream.expires,
    });
    if (this.stopping) return stopped();
    if (!result.ok && result.reason !== "unknown") {
      this.store.transaction(() => {
        this.store.delete("active-stream", stream.conversation);
        this.store.delete("stream", id);
        this.store.useReply(target.id, passiveRejections.has(result.code ?? 0));
      });
      return owner !== null && result.code !== undefined && result.written
        ? failure("unsupported", result.detail) : publicResult(result);
    }
    if (result.ok) {
      stream.confirmed = true;
      this.save(stream);
    }
    this.scheduleDeadline(stream);
    return result.ok ? ok(id) : publicResult(result);
  }

  async partial(stream: Stream, text: string, onWrite?: (id: string) => void): Promise<SendResult> {
    const unchanged = stream.text === text && stream.confirmed;
    stream.placeholder = false;
    stream.text = text;
    stream.confirmed = unchanged;
    this.save(stream);
    if (unchanged) return ok(stream.id);
    const remaining = stream.lastAt + this.options.timings.partialIntervalMs - Date.now();
    if (remaining > 0) {
      if (!this.updates.has(stream.id)) {
        this.updates.set(stream.id, setTimeout(() => {
          this.updates.delete(stream.id);
          if (this.stopping) return;
          void this.serial.run(stream.conversation, async () => {
            if (this.stopping) return;
            const current = this.get(stream.id);
            if (current?.phase === "open" && !current.planId && current.deadline > Date.now()) {
              await this.writePartial(current);
            }
          }).catch(() => this.options.log("warn", "企业微信流式更新暂未送达。"));
        }, remaining));
      }
      return ok(stream.id);
    }
    this.clearUpdate(stream.id);
    return this.writePartial(stream, onWrite);
  }

  async writePartial(stream: Stream, onWrite?: (id: string) => void): Promise<SendResult> {
    const result = await this.delivery.frame(stream.conversation, streamBody(stream.id, false, partialText(stream.text)), {
      reqId: stream.target.reqId, intermediate: true, waitMax: 0,
      beforeSend: () => {
        stream.lastAt = Date.now();
        this.save(stream);
        onWrite?.(stream.id);
      },
      beforeWrite: () => !this.stopping && Date.now() < stream.expires,
    });
    if (this.stopping) return stopped();
    if (result.ok) {
      stream.confirmed = true;
      this.save(stream);
    }
    if (result.ok || result.reason === "rate-limited") return ok(stream.id);
    return publicResult(result);
  }

  scheduleDeadline(stream: Stream) {
    clearTimeout(this.deadlines.get(stream.id));
    const timer = setTimeout(() => {
      this.deadlines.delete(stream.id);
      if (this.stopping) return;
      void this.serial.run(stream.conversation, async () => {
        if (this.stopping) return;
        const current = this.get(stream.id);
        if (current?.phase === "open") await this.expire(current, expiredNote);
      }).catch(() => this.options.log("warn", "企业微信流式回复未能自动收尾。"));
    }, Math.max(0, stream.deadline - Date.now()));
    this.deadlines.set(stream.id, timer);
  }

  clearUpdate(id: string) {
    clearTimeout(this.updates.get(id));
    this.updates.delete(id);
  }

  close(stream: Stream, rewrittenPlan?: Plan) {
    this.store.transaction(() => {
      this.save(stream);
      if (rewrittenPlan) this.outbox.save(rewrittenPlan);
      if (this.store.get<string>("active-stream", stream.conversation) === stream.id) {
        this.store.delete("active-stream", stream.conversation);
      }
    });
    this.clearUpdate(stream.id);
    clearTimeout(this.deadlines.get(stream.id));
    this.deadlines.delete(stream.id);
  }

  retire(stream: Stream) {
    const plan = stream.planId ? this.outbox.get(stream.planId) : undefined;
    const first = plan?.stages[0];
    if (first?.state) {
      stream.phase = "final";
      this.close(stream);
      return false;
    }
    stream.phase = "expired";
    if (first?.kind === "text" && first.passive && plan) {
      delete first.passive;
      first.id = outboundId();
      if (!first.text) plan.stages.shift();
    }
    this.close(stream, plan);
    return true;
  }

  async expire(stream: Stream, note: string) {
    if (!this.retire(stream)) return;
    const content = note === stoppedNote && stream.placeholder ? note :
      partialText(stream.text, "\n\n" + note);
    const result: AttemptResult = await this.delivery.frame(stream.conversation, streamBody(stream.id, true, content), {
      reqId: stream.target.reqId, waitMax: 0, beforeWrite: () => Date.now() < stream.expires,
    });
    if (!result.ok && !this.stopping) this.options.log("warn", "企业微信流式回复的自动收尾未获确认。");
  }

  async stop() {
    this.stopping = true;
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    for (const timer of this.updates.values()) clearTimeout(timer);
    this.deadlines.clear();
    this.updates.clear();
    const open = this.store.list<Stream>("stream").filter(stream => stream.phase === "open");
    const tasks = open.map(stream => this.serial.run(stream.conversation, async () => {
      if (this.delivery.signal.aborted) return;
      const live = this.get(stream.id);
      if (live?.phase === "open") await this.expire(live, stoppedNote);
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 500); }),
    ]);
    clearTimeout(timer);
    for (const stream of open) {
      const live = this.get(stream.id);
      if (live?.phase === "open") this.retire(live);
    }
  }
}

import { randomUUID } from "node:crypto";
import type { Options } from "./config.ts";
import { cardCopy, templateCard, type Card } from "./cards.ts";
import { type Delivery, failure, publicResult, stopped, type AttemptResult } from "./delivery.ts";
import type { Choices } from "./inbox.ts";
import { inspectAttachment, readUpload, type Upload } from "./media.ts";
import { destination, markdown, streamBody } from "./protocol.ts";
import { day, type Store, type ReplyTarget } from "./store.ts";
import { cardSubtitle, splitMarkdown } from "./text.ts";
import type { Button, OutboundMessage, SendResult } from "./types.ts";
import { passiveRejections } from "./wire.ts";

interface Passive { id: string; reqId: string; replyId: string; expires: number; resumable: boolean }
interface Choice { number: number; button: Button }
type Stage = {
  id: string;
  state?: "sending" | "sent" | "unknown";
  uncertain?: boolean;
} & (
  | { kind: "text"; text: string; passive?: Passive; choices?: Choice[] }
  | { kind: "media"; upload: Upload; material?: { id: string; expires: number } }
  | { kind: "card"; card: Card; choices: Choice[]; foldedText?: string }
);

export interface Plan {
  id: string;
  key: string;
  conversation: string;
  stages: Stage[];
}

export function outboundId() {
  return `wecom-${randomUUID()}`;
}

export function sendPlanId(m: OutboundMessage) {
  return JSON.stringify(["send", m.conversation, m.key]);
}

export function messageError(m: OutboundMessage) {
  if (!destination(m.conversation)) return failure("unsupported", "企业微信会话需使用 single: 或 group: 开头，并带上会话 ID。");
  if (!m.text.trim() && !m.attachments?.length && !m.buttons?.length) return failure("unsupported", "没有可发送的内容。");
}

export function passiveTarget(target: ReplyTarget, id: string, resumable: boolean, expires = target.received + day): Passive {
  return { id, reqId: target.reqId, replyId: target.id, expires, resumable };
}

function fallbackText(choices: Choice[]) {
  return "请回复数字选择：\n" + choices.map(({ number, button }) =>
    `${number}. ${Array.from(button.label || button.id).slice(0, 112).join("").replace(/\s+/g, " ")}`).join("\n");
}

function cardMayFallback(result: AttemptResult) {
  return !result.ok && result.reason === "unsupported" && result.code !== undefined;
}

export class Outbox {
  store: Store;
  options: Options;
  delivery: Delivery;

  constructor(store: Store, options: Options, delivery: Delivery) {
    this.store = store;
    this.options = options;
    this.delivery = delivery;
  }

  get(id: string) {
    return this.store.get<Plan>("plan", id);
  }

  save(plan: Plan) {
    this.store.set("plan", plan.id, plan);
  }

  async prepare(id: string, m: OutboundMessage, stream?: Passive): Promise<Plan | Extract<SendResult, { ok: false }>> {
    const error = messageError(m);
    if (error && !stream) return error;
    let uploads: Upload[];
    try {
      uploads = await Promise.all((m.attachments ?? []).map(inspectAttachment));
    } catch (error) {
      return failure("unsupported", (error as NodeJS.ErrnoException).code ?
        "有附件无法读取。请确认文件还在，并且可读。" : (error as Error).message);
    }
    if (this.delivery.signal.aborted) return stopped();
    const { conversation, key } = m;
    const buttons = m.buttons ?? [];
    const cardMode = this.options.buttons !== "text";
    const { subtitle } = cardCopy(m);
    const fold = !stream && cardMode && buttons.length && !uploads.length && cardSubtitle(subtitle);
    const text = fold ? [] : splitMarkdown(m.text);
    const stages: Stage[] = text.map(value => ({ id: outboundId(), kind: "text", text: value }));

    const reply = !stream && stages.length && m.replyTo ? this.store.findReply(conversation, m.replyTo) : undefined;
    const passive = stream ?? (reply ? passiveTarget(reply, outboundId(), false) : undefined);
    if (passive) {
      stages[0] = { kind: "text", text: text[0] ?? "", id: passive.id, passive };
    }
    for (const upload of uploads) stages.push({ id: outboundId(), kind: "media", upload });

    for (let i = 0; i < buttons.length; i += 6) {
      const batch = buttons.slice(i, i + 6);
      const choices = batch.map((button, offset) => ({ button, number: i + offset + 1 }));
      const id = outboundId();
      if (cardMode) {
        const folded = fold && i === 0;
        const card = { id, conversation, key, title: m.presentation?.title ?? "请选择", subtitle: folded ? subtitle : "", buttons: batch };
        stages.push({ id, kind: "card", card, choices, ...(folded && { foldedText: m.text }) });
      } else {
        stages.push({ id, kind: "text", text: fallbackText(choices), choices });
      }
    }
    return { id, key, conversation, stages };
  }

  async deliver(plan: Plan, retryStream = false): Promise<SendResult> {
    const signal = this.delivery.signal;
    const waiting = plan.stages.find(stage => stage.state !== "sent");
    if (waiting && (waiting.state === "unknown" || waiting.state === "sending") &&
        !(retryStream && waiting.kind === "text" && waiting.passive?.resumable)) {
      return failure("unknown", "上一回发送没有收到确认。");
    }
    // Recheck files that still need uploading before resuming a partially sent plan.
    for (const stage of plan.stages) {
      if (stage.kind !== "media" || stage.state === "sent" || (stage.material && stage.material.expires > Date.now())) continue;
      try {
        await inspectAttachment({ path: stage.upload.path, kind: stage.upload.type === "video" ? "file" : stage.upload.type, mime: "video/mp4" });
      } catch {
        return failure("unsupported", "有附件无法读取，或文件大小已超出上传限制。");
      }
    }

    for (const [index, original] of plan.stages.entries()) {
      let stage = original;
      if (signal.aborted) return stopped();
      if (stage.state === "sent") continue;
      if (stage.kind === "text" && stage.passive && !stage.passive.resumable &&
          !stage.state && !this.store.findReply(plan.conversation, stage.passive.replyId)) {
        delete stage.passive;
        this.save(plan);
      }
      if (stage.state === "sending" || stage.state === "unknown") stage.uncertain = true;
      let result = await this.deliverStage(plan, stage);
      if (signal.aborted) return stopped();

      if (!result.ok && stage.kind === "text" && stage.passive &&
          (passiveRejections.has(result.code ?? 0) || (result.reason === "unknown" && result.written === false))) {
        if (stage.uncertain) {
          result = failure("unknown", "上一次定稿可能已经送达，企业微信未确认本次重试。");
        } else {
          this.store.useReply(stage.passive.replyId, true);
          delete stage.passive;
          delete stage.state;
          this.save(plan);
          result = stage.text ? await this.deliverStage(plan, stage) : { ok: true };
        }
      }

      if (stage.kind === "card" && cardMayFallback(result)) {
        const { id, choices, foldedText } = stage;
        const text = splitMarkdown((foldedText ? foldedText + "\n\n" : "") + fallbackText(choices));
        const replacements = text.map((part, i): Stage => ({
          id: i === 0 ? id : outboundId(), kind: "text", text: part,
          ...(i === text.length - 1 && { choices }),
        }));
        this.store.transaction(() => {
          plan.stages.splice(index, 1, ...replacements);
          this.store.delete("card", id);
          this.save(plan);
        });
        stage = replacements[0];
        result = await this.deliverStage(plan, stage);
      }

      if (signal.aborted) return stopped();
      if (!result.ok) {
        if (stage.uncertain || result.reason === "unknown") stage.state = "unknown";
        else delete stage.state;
        if (stage.kind === "text" && stage.passive && !stage.passive.resumable && stage.state !== "unknown") {
          this.store.useReply(stage.passive.replyId, false);
        }
        this.save(plan);
        return publicResult(stage.uncertain && result.reason !== "unknown"
          ? failure("unknown", `之前的定稿仍未确认。${result.detail}`) : result);
      }

      this.store.transaction(() => {
        if (stage.kind === "text" && stage.choices) this.saveChoices(plan, stage.id, stage.choices);
        stage.state = "sent";
        delete stage.uncertain;
        this.save(plan);
      });
    }
    return { ok: true, messageIds: plan.stages.map(stage => stage.id) };
  }

  async deliverStage(plan: Plan, stage: Stage): Promise<AttemptResult> {
    const { conversation } = plan;
    const beforeSend = () => this.store.transaction(() => {
      stage.state = "sending";
      if (stage.kind === "text" && stage.passive) this.store.useReply(stage.passive.replyId, true);
      if (stage.kind === "card") this.store.set("card", stage.id, stage.card);
      this.save(plan);
    });

    switch (stage.kind) {
      case "text": {
        const passive = stage.passive;
        const body = passive ? streamBody(passive.id, true, stage.text) : markdown(stage.text);
        return this.delivery.frame(conversation, body, { beforeSend, reqId: passive?.reqId,
          beforeWrite: passive && (() => Date.now() < passive.expires) });
      }
      case "card": {
        const { id, title, subtitle, buttons } = stage.card;
        return this.delivery.frame(conversation, { msgtype: "template_card", template_card: templateCard(id, title, subtitle, buttons) },
          { beforeSend });
      }
      case "media": {
        if (!stage.material || stage.material.expires <= Date.now()) {
          let bytes: Buffer;
          try {
            bytes = await readUpload(stage.upload);
          } catch {
            return failure("unsupported", "附件已变更，或已无法读取。");
          }
          if (this.delivery.signal.aborted) return stopped();
          const uploaded = await this.delivery.upload(conversation, bytes, stage.upload.type, stage.upload.name);
          if (this.delivery.signal.aborted) return stopped();
          if (uploaded.failure) return uploaded.failure;
          stage.material = { id: uploaded.mediaId, expires: Date.now() + 3 * day };
          this.save(plan);
        }
        const type = stage.upload.type;
        return this.delivery.frame(conversation, { msgtype: type, [type]: { media_id: stage.material.id } }, { beforeSend });
      }
    }
  }

  saveChoices(plan: Plan, id: string, choices: Choice[]) {
    const { conversation, key } = plan;
    const marker = this.store.get<string>("choice-plan", conversation);
    const prior = this.store.get<Choices>("choices", conversation);
    if (marker === plan.id && !prior) return;
    const mapped = Object.fromEntries(choices.map(({ number, button }) => [number, { id: button.id, messageId: id }]));
    const combined = { ...(marker === plan.id ? prior?.buttons : {}), ...mapped };
    const now = Date.now();
    const starts = marker === plan.id ? prior?.starts ?? now : now;
    this.store.set("choices", conversation, { key, buttons: combined, starts, expires: now + day } satisfies Choices);
    this.store.set("choice-plan", conversation, plan.id);
  }
}

import { fail as invariantFailure } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { approvalCopy } from "./approval-copy.ts";
import { enqueue, parse, routeOf, type ApprovalRow, type Job, type Receipt, type Route, type Store } from "./store.ts";
import type { ApprovalOutcome, ApprovalRequest, Button, HostConfig, InboundMessage, OutboundMessage } from "./types.ts";

const positive = new Set(["同意", "可以", "行", "好", "发吧", "ok", "yes"]);
const negative = new Set(["不同意", "不行", "不要", "算了", "no", "拒绝"]);
interface Waiter { promise: Promise<ApprovalOutcome>; finish(outcome: ApprovalOutcome): void }

export function localTime(at: number, reference: string | number): string {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.toDateString() === new Date(reference).toDateString() ? time
    : `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ${time}`;
}

function duration(ms: number) {
  return ms >= 60_000 ? `${Math.ceil(ms / 60_000)} 分钟` : `${Math.ceil(ms / 1000)} 秒`;
}

export class Approvals {
  readonly waiting = new Map<string, Waiter>();
  readonly store: Store;
  readonly config: HostConfig;
  readonly now: () => number;
  readonly wake: () => void;
  constructor(
    store: Store,
    config: HostConfig,
    now: () => number,
    wake: () => void,
  ) {
    this.store = store;
    this.config = config;
    this.now = now;
    this.wake = wake;
  }

  recover() {
    for (const row of this.store.all<ApprovalRow>("SELECT * FROM approval WHERE state='pending'")) {
      this.finish(row, "cancelled", "PA 重启过，这次不算数了");
    }
  }

  request(request: ApprovalRequest): Promise<ApprovalOutcome> {
    if (request.signal?.aborted) return Promise.resolve("cancelled");
    if (!this.store.get("SELECT 1 FROM binding LIMIT 1")) return Promise.resolve("unavailable");
    const id = request.id ?? randomUUID();
    const existing = this.store.get<ApprovalRow>("SELECT * FROM approval WHERE id=?", id);
    if (existing) return this.waiting.get(id)?.promise ?? Promise.resolve(existing.outcome ?? "cancelled");
    const timeout = request.timeoutMs ?? this.config.approval.timeoutMs;
    const key = `approval:${id}`;
    const { title, reason } = approvalCopy(request);
    const buttons: Button[] = [{ id: "allow", label: "同意", style: "primary" }, { id: "reject", label: "不同意", style: "danger" }];
    if (this.config.approval.allowRevise) buttons.push({ id: "revise", label: "先别，我说两句" });
    const lines = [title];
    if (reason) lines.push(reason);
    if (this.config.approval.style === "detail") {
      if (this.config.approval.showArguments && request.detail) lines.push(request.detail);
      lines.push(`工具：${request.toolName}`);
    }
    lines.push(`${duration(timeout)}内没回的话，我就先不做。`);
    this.store.transaction(() => {
      enqueue(this.store, { key, text: lines.join("\n\n"), urgent: true, buttons, approval: id, approvalTimeoutMs: timeout,
        presentation: { kind: "approval", title, tone: "warning" } }, this.now());
      this.store.run("INSERT INTO approval (id,key,deadline) VALUES (?, ?, ?)", id, key, this.now() + timeout);
    });
    const abort = () => {
      const row = this.store.get<ApprovalRow>("SELECT * FROM approval WHERE id=?", id);
      if (row) this.finish(row, "cancelled", request.signal?.reason === "pa-answered-elsewhere"
        ? "已在网页上处理" : "这件事取消了");
    };
    const { promise, resolve } = Promise.withResolvers<ApprovalOutcome>();
    const timer = setTimeout(() => { this.sweep(); this.wake(); }, Math.max(0, timeout));
    this.waiting.set(id, {
      promise,
      finish: outcome => {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", abort);
        resolve(outcome);
      },
    });
    request.signal?.addEventListener("abort", abort, { once: true });
    this.wake();
    return promise;
  }

  resultKey(key: string, route: Route, messageId: string) {
    return key + ":result:" + JSON.stringify([route.channel, route.account, route.conversation, messageId]);
  }

  sweep() {
    for (const row of this.store.all<ApprovalRow>("SELECT * FROM approval WHERE state='pending' AND deadline<=?", this.now())) {
      this.finish(row, "rejected", "等太久没动静，我就先不做了");
    }
    for (const card of this.store.all<Receipt & { resolved: number; note: string; actor: string | null; outcome: ApprovalOutcome; deadline: number; payload: string }>(
      `SELECT r.*,a.resolved,a.note,a.actor,a.outcome,a.deadline,original.payload FROM receipt r JOIN approval a USING(key) JOIN outbox original USING(key)
        WHERE a.state='done' AND NOT EXISTS (SELECT 1 FROM outbox o
          WHERE o.key=a.key || ':result:' || json_array(r.channel,r.account,r.conversation,r.messageId))`)) {
      const original = parse<Job>(card.payload);
      const [oldTitle, ...body] = original.text.split("\n\n");
      if (/^[^\n]+内没回的话，我就先不做。$/.test(body.at(-1) ?? "")) body.pop();
      const legacyTool = /^使用 ([a-z0-9_.-]+)$/i.exec(oldTitle)?.[1];
      const { title, reason: summary } = legacyTool
        ? approvalCopy({ toolName: legacyTool, reason: body.join("\n\n") })
        : { title: original.presentation?.title ?? oldTitle, reason: body.join("\n\n") };
      const length = original.approvalTimeoutMs ?? this.config.approval.timeoutMs;
      const time = localTime(card.resolved, card.deadline - length);
      let status: string;
      let line: string;
      if (card.outcome === "allowed-once") {
        status = "已同意";
        line = `✅ 已同意 · ${time}`;
      } else if (card.actor) {
        status = "没同意";
        line = `🚫 没同意 · ${time}`;
      } else if (card.note === "等太久没动静，我就先不做了") {
        status = "已超时";
        line = `⌛ 等了 ${duration(length)}没回，我就先不做了`;
      } else if (card.note === "已在网页上处理") {
        status = "已在网页上处理";
        line = `在网页上处理了 · ${time}`;
      } else {
        status = "已取消";
        line = `${card.note} · ${time}`;
      }
      const heading = `${status}：${title}`;
      const notice = `${line}\n\n${title}`;
      enqueue(this.store, {
        key: this.resultKey(card.key, card, card.messageId),
        text: [heading, line, summary].filter(Boolean).join("\n\n"),
        urgent: true, direct: true, destination: routeOf(card), bypassWindow: true, resultOf: card.key,
        edit: { messageId: card.messageId, timeoutMs: Math.min(2000, this.config.delivery.sendTimeoutMs),
          ...(!card.actor ? { fallback: false, notice } : {}) },
        presentation: { kind: "approval", title: heading, tone: card.outcome === "allowed-once" ? "success" : "neutral" },
      }, this.now());
    }
  }

  handleReply(m: InboundMessage, receipt: Receipt | undefined): boolean {
    if (m.attachments.length) return false;
    const text = m.text.trim().toLowerCase().replace(/[。！!]+$/, "");
    let row: ApprovalRow | undefined;
    if (receipt) {
      if (!positive.has(text) && !negative.has(text)) return false;
      row = this.store.get("SELECT * FROM approval WHERE key=?", receipt.key);
    } else if (!m.replyTo && ["同意", "不同意", "拒绝"].includes(m.text.trim())) {
      const rows = this.store.all<ApprovalRow>("SELECT * FROM approval WHERE state='pending' AND deadline>? LIMIT 2", this.now());
      if (rows.length === 1) row = rows[0];
    }
    if (!row) return false;
    this.answer(row, positive.has(text) ? "allow" : "reject", m.sender.name ?? m.sender.id, m);
    return true;
  }

  handleButton(key: string, button: string, actor: string, route: Route): boolean {
    const row = this.store.get<ApprovalRow>("SELECT * FROM approval WHERE key=?", key);
    if (!row) return false;
    this.answer(row, button, actor, route);
    return true;
  }

  private answer(row: ApprovalRow, button: string, actor: string, route: Route) {
    if (row.state === "pending" && row.deadline <= this.now()) {
      this.finish(row, "rejected", "等太久没动静，我就先不做了");
      row = (this.store.get<ApprovalRow>("SELECT * FROM approval WHERE id=?", row.id) ?? invariantFailure("Expected this.store.get"));
    }
    if (row.state === "done") {
      if (row.actor || row.hinted) return;
      this.store.transaction(() => {
        this.store.run("UPDATE approval SET hinted=1 WHERE id=?", row.id);
        enqueue(this.store, { key: `${row.key}:late`, text: "这条审批已经过期了。", urgent: true,
          direct: true, destination: routeOf(route), bypassWindow: true }, this.now());
      });
      this.wake();
      return;
    }
    if (button === "allow") this.finish(row, "allowed-once", "已同意，这次会继续做", actor);
    if (button === "reject") this.finish(row, "rejected", "已拒绝，这次先不做", actor);
    if (button === "revise") {
      this.finish(row, "rejected", "先不做了。你直接告诉我想怎么改就行。", actor);
      enqueue(this.store, { key: `${row.key}:revise`, text: "你直接告诉我想怎么改就行。", urgent: true,
        direct: true, destination: routeOf(route), bypassWindow: true }, this.now());
    }
  }

  private finish(row: ApprovalRow, outcome: ApprovalOutcome, note: string, actor?: string) {
    const changed = this.store.transaction(() => {
      const result = this.store.run(`UPDATE approval SET state='done',outcome=?,note=?,actor=?,resolved=?
        WHERE id=? AND state='pending'`, outcome, note, actor ?? null, this.now(), row.id);
      if (result.changes) {
        this.store.run("UPDATE outbox SET state='cancelled',finishedAt=? WHERE key=? AND state IN ('queued','sending','uncertain')", this.now(), row.key);
      }
      return result.changes;
    });
    if (changed) {
      this.waiting.get(row.id)?.finish(outcome);
      this.waiting.delete(row.id);
      this.wake();
    }
  }

  stop() {
    for (const waiting of this.waiting.values()) waiting.finish("cancelled");
    this.waiting.clear();
  }
}

export function buttonLabel(outbound: string | undefined, buttonId: string, job: Job) {
  const index = outbound ? parse<OutboundMessage>(outbound).buttons?.findIndex(b => b.id === buttonId) ?? -1 : -1;
  return index >= 0 ? job.buttons?.[index] : job.buttons?.find(button => button.id === buttonId);
}

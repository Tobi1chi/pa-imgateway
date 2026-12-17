
import { randomInt, randomUUID } from "node:crypto";
import { copyFile, mkdir, open } from "node:fs/promises";
import { basename, join } from "node:path";
import { buttonLabel, localTime, type Approvals } from "./approval.ts";
import { retryDelay, type Outbound } from "./outbound.ts";
import { enqueue, NEVER, parse, routeOf, type Job, type PairRow, type Store } from "./store.ts";
import { removeAttachment } from "./retention.ts";
import { untilAbort } from "./wait.ts";
import type { Attachment, ChannelHostOptions, HostConfig, InboundAction, InboundMessage, UserMessage } from "./types.ts";

interface InboxRow {
  channel: string; account: string; conversation: string;
  seq: number; id: string; payload: string; kind: "message" | "action"; attempts: number; dispatch: string | null; handedAt: number | null;
}
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export class Inbound {
  readonly running = new Map<string, Promise<void>>();
  readonly ingress = new Map<string, Promise<void>>();
  readonly store: Store;
  readonly config: HostConfig;
  readonly options: ChannelHostOptions;
  readonly outbound: Outbound;
  readonly approvals: Approvals;
  readonly now: () => number;
  readonly wake: () => void;
  readonly signal: AbortSignal;
  constructor(
    store: Store,
    config: HostConfig,
    options: ChannelHostOptions,
    outbound: Outbound,
    approvals: Approvals,
    now: () => number,
    wake: () => void,
    signal: AbortSignal,
  ) {
    this.store = store;
    this.config = config;
    this.options = options;
    this.outbound = outbound;
    this.approvals = approvals;
    this.now = now;
    this.wake = wake;
    this.signal = signal;
  }

  message(message: InboundMessage) {
    const lane = JSON.stringify([message.channel, message.account, message.conversation]);
    const previous = this.ingress.get(lane);
    const work = (previous ?? Promise.resolve()).catch(() => {}).then(() => this.receive(message)).finally(() => {
      if (this.ingress.get(lane) === work) this.ingress.delete(lane);
    });
    this.ingress.set(lane, work);
    return work;
  }

  private async receive(message: InboundMessage) {
    this.signal.throwIfAborted();
    if (this.store.get("SELECT 1 FROM inbox WHERE id=?", message.id)) return;
    const groupsAllowed = !message.isGroup || this.config.group === "all"
      || (this.config.group === "mention-only" && message.mentionedBot);
    const files: Attachment[] = [];
    const canStore = !message.isGroup || (groupsAllowed && this.store.isBound(message, message.sender.id));
    let missing = 0;
    let used = false;
    try {
      if (canStore) {
        for (const attachment of message.attachments) {
          const copied = await this.saveAttachment(attachment);
          if (copied) files.push(copied);
          else missing++;
        }
      }
      this.signal.throwIfAborted();
      used = this.store.transaction(() => {
        if (this.store.get("SELECT 1 FROM inbox WHERE id=?", message.id)) return false;
        const owner = this.store.isBound(message, message.sender.id);
        const accepted = owner && groupsAllowed;
        const pairing = !owner && !message.isGroup;
        const keep = accepted || pairing;
        const notice = missing === 1 ? "（有个附件我没收到。）" : `（有 ${missing} 个附件我没收到。）`;
        const stored = { ...message,
          text: keep ? [message.text, ...(missing ? [notice] : [])].filter(Boolean).join("\n\n") : "",
          attachments: keep ? files : [] };
        const now = this.now();
        const result = this.store.run(`INSERT INTO inbox (seq,id,payload,kind,channel,account,conversation,state,due,finishedAt)
          VALUES (?,?,?,'message',?,?,?,?,?,?)`, this.store.nextInboundSeq(), message.id, JSON.stringify(stored), message.channel, message.account,
        message.conversation, accepted ? "pending" : pairing ? "pair" : "ignored", now, accepted ? null : now);
        if (keep) for (const file of files) this.store.run("DELETE FROM attachment_gc WHERE path=?", file.path);
        if (accepted) this.store.see(message, now, Number(result.lastInsertRowid));
        if (pairing) this.pair(stored);
        return keep;
      });
    } finally {
      if (!used) await Promise.all(files.map(file => this.discard(file.path)));
    }
    if (used && !message.attachments.length && (this.options.ready?.() ?? true)
      && this.store.get("SELECT 1 FROM inbox WHERE id=? AND state='pending'", message.id)
      && this.consumeApproval(message)) {
      this.store.run("UPDATE inbox SET state='done',finishedAt=? WHERE id=?", this.now(), message.id);
    }
    this.wake();
  }

  async action(action: InboundAction) {
    const id = `action:${action.id}`;
    if (!this.store.isBound(action, action.senderId)) return;
    const saved = this.store.transaction(() => this.store.run(`INSERT OR IGNORE INTO inbox (seq,id,payload,kind,channel,account,conversation,state,due)
      VALUES (?,?,?,'action',?,?,?,'pending',?)`, this.store.nextInboundSeq(), id, JSON.stringify(action), action.channel,
    action.account, action.conversation, this.now()));
    if (!saved.changes) return;
    const target = this.buttonTarget(action);
    if (target?.job.approval && this.approvals.handleButton(target.key, target.button.id, this.actor(action), action)) {
      this.store.run("UPDATE inbox SET state='done',finishedAt=? WHERE id=?", this.now(), id);
      this.approvals.sweep();
      this.outbound.schedule();
      this.wake();
      const editKey = this.approvals.resultKey(target.key, action, action.messageId);
      const work = this.outbound.running.get(editKey);
      if (work) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, 2000); })]); }
        finally { clearTimeout(timer); }
      }
      return;
    }
    this.wake();
  }

  private async saveAttachment(a: Attachment): Promise<Attachment | undefined> {
    const dir = join(this.options.dataDir, "attachments");
    const name = a.name ?? basename(a.path);
    const path = join(dir, `${randomUUID()}-${basename(a.path).slice(-100)}`);
    this.store.run("INSERT INTO attachment_gc VALUES (?,?)", path, NEVER);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await copyFile(a.path, path);
      const file = await open(path, "r");
      try { await file.sync(); } finally { await file.close(); }
      return { ...a, name, path };
    } catch {
      await this.discard(path);
      this.options.log?.("warn", "有个通道附件没能保存");
    }
  }

  private async discard(path: string) {
    try {
      await removeAttachment(path);
      this.store.run("DELETE FROM attachment_gc WHERE path=?", path);
    } catch {
      this.store.run("UPDATE attachment_gc SET readyAt=? WHERE path=?", this.now(), path);
    }
  }

  private pair(m: InboundMessage) {
    const now = this.now();
    let pair = this.store.get<PairRow>(`SELECT * FROM pair WHERE channel=? AND account=? AND senderId=?
        AND consumed=0 AND expiresAt>? ORDER BY created DESC LIMIT 1`, m.channel, m.account, m.sender.id, now);
    if (!pair) {
      let code: string;
      do {
        code = Array.from({ length: Math.max(1, this.config.pairing.codeLength) }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
      } while (this.store.get("SELECT 1 FROM pair WHERE code=?", code));
      pair = { ...routeOf(m), code, senderId: m.sender.id, name: m.sender.name, expiresAt: now + this.config.pairing.ttlMs,
        conversation: m.conversation, lastReply: null, messageId: m.id, created: now };
      this.store.run("INSERT INTO pair VALUES (?,?,?,?,?,?,?,?,?,?,0)", pair.code, m.channel, m.account, m.sender.id,
        m.sender.name ?? null, m.conversation, pair.expiresAt, now, null, m.id);
    } else {
      this.store.run("UPDATE pair SET name=?,conversation=?,messageId=? WHERE code=?", m.sender.name ?? null, m.conversation, m.id, pair.code);
    }
    if (pair.lastReply !== null && now - pair.lastReply < this.config.pairing.replyCooldownMs) return;
    enqueue(this.store, { key: `pair:code:${pair.code}:${m.id}`,
      text: `我们还没绑定。在 PA 那台机器上运行 \`${process.env.PA_PAIR_COMMAND || "pa-imgateway pair"} ${pair.code}\` 就行。这串码 ${Math.ceil(this.config.pairing.ttlMs / 60_000)} 分钟有效。`,
      urgent: true, destination: routeOf(m), direct: true, bypassWindow: true, pairCode: pair.code }, now);
    this.store.run("UPDATE pair SET lastReply=? WHERE code=?", now, pair.code);
  }

  sweep() {
    this.store.run(`UPDATE outbox SET state='cancelled',finishedAt=? WHERE state='queued' AND EXISTS (
      SELECT 1 FROM pair WHERE code=json_extract(outbox.payload,'$.pairCode') AND (consumed=1 OR expiresAt<=?))`, this.now(), this.now());
  }

  schedule() {
    if (this.signal.aborted || !(this.options.ready?.() ?? true)) return;
    const rows = this.store.all<InboxRow>(`SELECT i.* FROM inbox i
      WHERE i.state='pending' AND i.due<=? AND NOT EXISTS (
        SELECT 1 FROM inbox p WHERE p.state='pending' AND p.seq<i.seq AND p.kind=i.kind
        AND p.channel=i.channel AND p.account=i.account AND p.conversation=i.conversation)
      ORDER BY i.seq`, this.now());
    for (const row of rows) {
      const lane = JSON.stringify([row.channel, row.account, row.conversation, row.kind]);
      if (this.running.has(lane)) continue;
      const work = Promise.resolve().then(() => this.process(row)).catch(() => {
        this.options.log?.("error", "处理入站队列时 SQLite 出错");
      }).finally(() => {
        this.running.delete(lane);
        this.wake();
      });
      this.running.set(lane, work);
    }
  }

  private async process(row: InboxRow) {
    if (this.signal.aborted) return;
    try {
      if (row.kind === "message") await this.handleMessage(row);
      else await this.handleAction(row);
      if (!this.signal.aborted) this.store.run("UPDATE inbox SET state='done',finishedAt=? WHERE seq=?", this.now(), row.seq);
    } catch {
      if (this.signal.aborted) return;
      this.options.log?.("warn", "主人消息暂未交给助理，稍后重试");
      this.store.run("UPDATE inbox SET attempts=attempts+1,due=? WHERE seq=?", this.now() + retryDelay(this.config, row.attempts), row.seq);
    }
  }

  private consumeApproval(message: InboundMessage) {
    const receipt = message.replyTo ? this.outbound.receipt(message, message.replyTo) : undefined;
    return this.approvals.handleReply(message, receipt);
  }

  private async handleMessage(row: InboxRow) {
    const m = parse<InboundMessage>(row.payload);
    if (!this.store.isBound(m, m.sender.id)) return;
    const receipt = m.replyTo ? this.outbound.receipt(m, m.replyTo) : undefined;
    if (this.approvals.handleReply(m, receipt)) return;
    const topic = receipt?.topic ?? (m.threadId ? this.outbound.receipt(m, m.threadId)?.topic
      ?? this.store.get<{ topic: string }>("SELECT topic FROM topic WHERE channel=? AND account=? AND conversation=? AND messageId=?",
        m.channel, m.account, m.conversation, m.threadId)?.topic : undefined);
    if (m.attachments.some(a => a.kind === "voice" && !a.transcript)) {
      const transcriber = this.options.transcriber?.();
      if (transcriber) {
        for (const attachment of m.attachments) {
          if (attachment.kind !== "voice" || attachment.transcript) continue;
          if (this.signal.aborted) return;
          try { attachment.transcript = await untilAbort(() => transcriber.transcribe(attachment), this.signal, this.config.voice.transcribeTimeoutMs); }
          catch { if (!this.signal.aborted) this.options.log?.("warn", "语音暂未转写，原文件仍会交给助理"); }
        }
        if (this.signal.aborted) return;
        this.store.run("UPDATE inbox SET payload=? WHERE seq=?", JSON.stringify(m), row.seq);
      }
    }
    const text = !m.text.trim() && m.attachments.length && m.attachments.every(a => a.kind === "voice")
      ? m.attachments.flatMap(a => a.transcript ? [a.transcript] : []).join("\n") || m.text : m.text;
    await this.dispatch(row, {
      id: m.id, channel: m.channel, conversation: m.conversation, at: m.at, text, attachments: m.attachments,
      ...(receipt ? { replyToKey: receipt.key } : {}), ...(topic != null ? { topic } : {}),
    });
  }

  private buttonTarget(a: InboundAction) {
    const token = a.buttonId.match(/^([A-Za-z0-9_-]{8})\./)?.[1];
    const findToken = token ? this.store.get<{ key: string; outbound: string }>(
      "SELECT key,outbound FROM token WHERE token=? AND channel=? AND account=? AND conversation=?",
      token, a.channel, a.account, a.conversation) : undefined;
    const receipt = this.outbound.receipt(a, a.messageId);
    const key = findToken?.key ?? receipt?.key;
    if (!key) return;
    const outbox = this.store.get<{ payload: string; chosen: string | null }>("SELECT payload,chosen FROM outbox WHERE key=?", key);
    if (!outbox) return;
    const job = parse<Job>(outbox.payload);
    const source = findToken?.outbound ?? receipt?.outbound;
    const button = buttonLabel(source, a.buttonId, job);
    if (!button) return;
    if (findToken && !receipt && a.messageId) {
      this.store.transaction(() => {
        this.store.run("INSERT OR IGNORE INTO receipt VALUES (?, ?, ?, ?, ?, ?, ?, ?)", key,
          a.channel, a.account, a.conversation, a.messageId, job.topic ?? null, findToken.outbound, token ?? null);
        this.store.run("UPDATE outbox SET state='sent',finishedAt=?,channel=?,pinned=NULL WHERE key=? AND state IN ('queued','uncertain','failed')", this.now(), a.channel, key);
      });
    }
    return { key, job, source, button, chosen: outbox.chosen };
  }

  private actor(a: InboundAction) {
    return this.store.get<{ name: string | null }>("SELECT name FROM binding WHERE channel=? AND account=? AND senderId=?",
      a.channel, a.account, a.senderId)?.name ?? a.senderId;
  }

  private async handleAction(row: InboxRow) {
    const a = parse<InboundAction>(row.payload);
    if (!this.store.isBound(a, a.senderId)) return;
    const target = this.buttonTarget(a);
    if (!target) {
      if (this.store.get(`SELECT 1 FROM outbox WHERE state='sending' AND channel=? AND json_extract(payload,'$.buttons') IS NOT NULL`, a.channel)) {
        throw new Error("等待发送回执");
      }
      return;
    }
    const { key, job, source, button, chosen } = target;
    if (this.approvals.handleButton(key, button.id, this.actor(a), a)) return;
    if (chosen && chosen !== a.id) return;
    this.store.transaction(() => {
      this.store.run("UPDATE outbox SET chosen=? WHERE key=? AND chosen IS NULL", a.id, key);
      const outbound = source ? parse<{ text: string }>(source) : job;
      enqueue(this.store, {
        key: `${key}:clicked`, text: `${outbound.text}\n\n已选：${button.label} · ${localTime(this.now(), a.at)}`,
        urgent: true, direct: true, bypassWindow: true, destination: routeOf(a), edit: { messageId: a.messageId },
      }, this.now());
    });
    await this.dispatch(row, {
      id: row.id, channel: a.channel, conversation: a.conversation, at: a.at,
      text: `[点了按钮] ${button.label}`, attachments: [], replyToKey: key, ...(job.topic ? { topic: job.topic } : {}),
    }, { ...a, id: row.id, key, buttonId: button.id });
  }

  private async dispatch(row: InboxRow, m: UserMessage, action?: InboundAction) {
    let service = this.options.agentmsg?.();
    let destination = row.dispatch ?? (service ? "agentmsg" : "main");
    const { main } = this.options;
    const hasMessage = main.hasMessage?.bind(main);
    if (destination === "main" && row.dispatch === "main" && service && hasMessage) {
      if (await untilAbort(() => hasMessage(m.id), this.signal)) return;
      if (this.signal.aborted) return;
      service = this.options.agentmsg?.();
      if (service) destination = "agentmsg";
    }
    if (destination === "agentmsg" && !service && row.handedAt === null) destination = "main";
    if (destination !== row.dispatch) this.store.run("UPDATE inbox SET dispatch=? WHERE seq=?", destination, row.seq);
    if (destination === "main") return untilAbort(() => main.followup(m), this.signal);
    if (!service) throw new Error("paAgentmsg 暂未就绪");
    this.store.run("UPDATE inbox SET handedAt=COALESCE(handedAt,?) WHERE seq=?", this.now(), row.seq);
    const recipient = service;
    const result = await untilAbort(() => action ? recipient.userAction(action) : recipient.userMessage(m), this.signal);
    if (this.signal.aborted) return;
    if (!result.accepted && !result.duplicate) {
      if (row.handedAt === null) this.store.run("UPDATE inbox SET handedAt=NULL WHERE seq=?", row.seq);
      throw new Error("paAgentmsg 暂未接收");
    }
  }
}

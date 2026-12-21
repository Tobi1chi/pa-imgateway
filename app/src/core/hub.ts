import { fail as invariantFailure } from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { ACCOUNT, CHANNEL } from "./config.ts";
import type { FileStore } from "./files.ts";
import {
  approvalFrame, approvalOutcome, deliverFrames, parseClientFrame, stateForButton,
  type ClientFrame, type DurableFrame, type HostAttachment,
} from "./frames.ts";
import { LinkHistory } from "./link-history.ts";
import { hashToken } from "./pairing.ts";
import type { Store } from "./store.ts";
import type { Attachment, CallOffer, ChannelSink, ChannelState, Device, Logger, OutboundMessage, SendResult, Settings } from "./types.ts";

export const CLOSE = { badFrame: 4400, unauthorized: 4401, replaced: 4409, version: 4426, goingAway: 1001 } as const;
export const MAX_TEXT_LENGTH = 16_000;

interface Connection {
  ws: WebSocket;
  device: Device;
  linkId: number;
  recordedAt: number;
  tokenHash: string;
  remote: boolean;
  lastIn: number;
  lastPing: number;
  /** False until welcome and the replay are written; frames pushed meanwhile go out with the replay. */
  ready: boolean;
  /** message/action frames are handed to the gateway one at a time, in order. */
  chain: Promise<void>;
}

interface Waiter { seq: number; resolve(acked: boolean): void }

export interface HubOptions {
  store: Store;
  files: FileStore;
  settings: Settings;
  logger?: Logger;
  now: () => number;
  agent(): Promise<{ name: string; avatarUrl: string }>;
}

const network = (detail: string): SendResult => ({ ok: false, reason: "network", detail });

export class Hub {
  readonly options: HubOptions;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private readonly sockets = new Set<WebSocket>();
  private readonly live = new Map<string, Connection>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly inflight = new Map<string, Promise<SendResult>>();
  private call?: { device: string; offer: CallOffer; remote: boolean; answered: boolean };
  private readonly typingTimers = new Map<string, NodeJS.Timeout>();
  private readonly timer: NodeJS.Timeout;
  private sink?: ChannelSink;
  private last?: ChannelState;
  private stopped = false;
  private readonly history: LinkHistory;

  constructor(options: HubOptions) {
    this.options = options;
    this.history = new LinkHistory(options.store, options.now(), () => options.logger?.warn("未能保存手机连接诊断。"));
    const tick = Math.max(20, Math.min(5_000, Math.floor(options.settings.pingAfterMs / 5)));
    this.timer = setInterval(() => this.tick(), tick);
    this.timer.unref();
  }

  private get store() { return this.options.store; }
  private now() { return this.options.now(); }

  start(sink: ChannelSink) {
    this.sink = sink;
    this.report();
  }

  online(deviceId: string): boolean { return this.live.has(deviceId); }
  connections(): number { return this.sockets.size; }

  // Channel state

  report() {
    if (this.stopped || !this.sink) return;
    const next: ChannelState = this.live.size ? { status: "connected" }
      : this.store.devices().length ? { status: "reconnecting", detail: "手机不在线。App 连上后会自动恢复。" }
      : { status: "needs-login", detail: "还没有配对手机。在主机上运行 pa-app-pair，用 App 扫码。" };
    if (this.last?.status === next.status && this.last.detail === next.detail) return;
    this.last = next;
    try { this.sink.state(next); } catch { this.options.logger?.warn("通道网关没收下手机通道的状态。"); }
  }

  // Socket lifecycle

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (this.stopped) { socket.destroy(); return; }
    this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws, req.headers["x-pa-remote-device"]));
  }

  private write(ws: WebSocket, frame: object) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  }

  private fail(ws: WebSocket, code: "unauthorized" | "bad-frame" | "version", detail: string) {
    const close = code === "unauthorized" ? CLOSE.unauthorized : code === "version" ? CLOSE.version : CLOSE.badFrame;
    this.write(ws, { t: "error", code, detail });
    this.close(ws, close, code);
  }

  private close(ws: WebSocket, code: number, reason: string) {
    if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
    setTimeout(() => ws.terminate(), 2_000).unref();
  }

  private accept(ws: WebSocket, remoteDevice: string | string[] | undefined) {
    if (this.stopped) { ws.terminate(); return; }
    this.sockets.add(ws);
    let connection: Connection | undefined;
    const hello = setTimeout(() => {
      this.options.logger?.warn("手机握手超时，未收到 hello，可重试（1013）。");
      this.close(ws, 1013, "hello-timeout");
    }, this.options.settings.helloTimeoutMs);
    hello.unref();
    ws.on("error", () => {});
    ws.on("close", code => {
      clearTimeout(hello);
      this.sockets.delete(ws);
      if (connection) this.history.end(connection.linkId, connection.lastIn, this.now(), "socket_close", code);
      if (connection && this.live.get(connection.device.id) === connection) {
        this.live.delete(connection.device.id);
        this.report();
      }
    });
    ws.on("message", (data: RawData, binary: boolean) => {
      if (this.stopped || ws.readyState !== WebSocket.OPEN) return;
      if (binary) return this.fail(ws, "bad-frame", "只接受文本帧");
      const frame = parseClientFrame(data.toString());
      if ("error" in frame) return this.fail(ws, frame.error, frame.detail);
      if (!connection) {
        if (frame.t !== "hello") return this.fail(ws, "unauthorized", "先发 hello");
        clearTimeout(hello);
        connection = this.authenticate(ws, frame, remoteDevice === frame.device.id);
        return;
      }
      connection.lastIn = this.now();
      if (connection.lastIn - connection.recordedAt >= 60_000) {
        connection.recordedAt = connection.lastIn;
        this.history.activity(connection.linkId, connection.lastIn);
      }
      this.handle(connection, frame);
    });
  }

  private authenticate(ws: WebSocket, hello: Extract<ClientFrame, { t: "hello" }>, remote: boolean): Connection | undefined {
    const tokenHash = hashToken(hello.token);
    const found = this.store.deviceByToken(tokenHash);
    if (!found || found.id !== hello.device.id) {
      this.fail(ws, "unauthorized", "令牌无效或已解除配对");
      return;
    }
    const previous = this.live.get(found.id);
    const now = this.now();
    if (previous) {
      this.history.end(previous.linkId, previous.lastIn, now, "replaced", CLOSE.replaced);
      this.close(previous.ws, CLOSE.replaced, "replaced");
    }
    const linkId = this.history.open(found.id, now, hello.client);
    this.store.touch(found.id, hello.device.name, hello.device.platform, now);
    // A phone that remembers more than the host has (state reset) keeps its ordering.
    this.store.raiseSeq(found.id, hello.lastSeq);
    this.acknowledge(found.id, hello.lastSeq);
    const device = this.store.device(found.id) ?? invariantFailure("Expected this.store.device");
    const connection: Connection = { ws, device, linkId, recordedAt: now, tokenHash, remote, lastIn: now, lastPing: 0, ready: false, chain: Promise.resolve() };
    this.live.set(device.id, connection);
    void this.options.agent().then(agent => {
      if (this.live.get(device.id) !== connection) return;
      this.write(ws, { t: "welcome", v: 1, agent, seq: this.store.device(device.id)?.seq ?? device.seq });
      for (const frame of this.store.frames(device.id, hello.lastSeq)) {
        this.write(ws, { ...JSON.parse(frame.payload), seq: frame.seq });
      }
      connection.ready = true;
      this.badge(device.id);
      this.report();
    }).catch(() => {
      this.history.end(linkId, connection.lastIn, this.now(), "agent_unavailable", 1013);
      this.close(ws, 1013, "agent-unavailable");
    });
    return connection;
  }

  private handle(connection: Connection, frame: ClientFrame) {
    const { ws, device } = connection;
    switch (frame.t) {
      case "hello": return this.fail(ws, "bad-frame", "重复的 hello");
      case "ack": return this.acknowledge(device.id, frame.seq);
      case "ping": return this.write(ws, { t: "pong", ts: frame.ts });
      case "pong": return;
      case "message":
      case "action":
        connection.chain = connection.chain.then(() => this.inbound(connection, frame)).catch(() => {
          this.options.logger?.warn("手机消息暂未交给通道网关，App 重连后会重发。");
        });
    }
  }

  private async inbound(connection: Connection, frame: Extract<ClientFrame, { t: "message" | "action" }>) {
    const { device, ws } = connection;
    const sink = this.sink;
    if (this.stopped || !sink || this.live.get(device.id) !== connection) return;
    const id = `${CHANNEL}:${ACCOUNT}:${device.id}:${frame.clientId}`;
    const accepted = (duplicate: boolean) => this.write(ws, { t: "accepted", clientId: frame.clientId, duplicate });
    if (this.store.accepted(device.id, frame.clientId)) return accepted(true);
    const at = new Date(this.now()).toISOString();
    if (frame.t === "action") {
      await sink.action({
        id, channel: CHANNEL, account: ACCOUNT, conversation: device.id, senderId: device.id, at,
        messageId: frame.key, buttonId: frame.buttonId,
      });
      if (this.stopped) return;
      this.store.accept(device.id, frame.clientId, this.now());
      accepted(false);
      const state = this.store.isApproval(device.id, frame.key) ? stateForButton(frame.buttonId) : undefined;
      if (state && this.store.closeApproval(device.id, frame.key)) {
        this.push(device.id, [{ t: "approval-state", key: frame.key, state }]);
        this.badge(device.id);
      }
      return;
    }
    const attachments: Attachment[] = [];
    let missing = 0;
    for (const item of frame.attachments) {
      const row = this.store.file(device.id, item.id);
      if (!row) { missing++; continue; }
      attachments.push({ kind: item.kind, path: row.path, mime: row.mime === "application/octet-stream" ? item.mime : row.mime,
        ...(item.name ?? row.name ? { name: item.name ?? row.name ?? undefined } : {}) });
    }
    const notice = missing ? (missing === 1 ? "（有个附件没找到，可能没传上来。）" : `（有 ${missing} 个附件没找到，可能没传上来。）`) : "";
    const text = [frame.text, notice].filter(Boolean).join("\n\n");
    if (!text && !attachments.length) {
      this.store.accept(device.id, frame.clientId, this.now());
      return accepted(false);
    }
    const threadId = frame.topic !== undefined ? this.store.topicAnchor(device.id, frame.topic) : undefined;
    await sink.message({
      id, channel: CHANNEL, account: ACCOUNT, conversation: device.id, isGroup: false,
      sender: { id: device.id, name: device.name }, at, text, attachments,
      ...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
      ...(threadId ? { threadId } : {}),
    });
    if (this.stopped) return;
    this.store.accept(device.id, frame.clientId, this.now());
    accepted(false);
  }

  // Durable frames

  private acknowledge(deviceId: string, seq: number) {
    const acked = this.store.ack(deviceId, seq);
    const waiting = this.waiters.get(deviceId);
    if (!waiting) return;
    for (const waiter of waiting) {
      if (waiter.seq <= acked) {
        waiting.delete(waiter);
        waiter.resolve(true);
      }
    }
  }

  /** Assigns sequence numbers, persists, and writes to the live connection if there is one. */
  private push(deviceId: string, frames: DurableFrame[], send?: string, record?: { messageIds: string[] }): number {
    const seqs = this.store.transaction(() => {
      const first = this.store.reserve(deviceId, frames.length);
      frames.forEach((frame, index) => {
        this.store.addFrame(deviceId, first + index, frame.t === "approval-state" ? `${frame.key}:state` : frame.key, JSON.stringify(frame), send ?? null);
        if (frame.t === "approval") this.store.openApproval(deviceId, frame.key, this.now());
      });
      const last = first + frames.length - 1;
      if (send && record) this.store.saveSend(deviceId, send, last, record.messageIds, this.now());
      return frames.map((_, index) => first + index);
    });
    const connection = this.live.get(deviceId);
    if (connection?.ready) frames.forEach((frame, index) => { this.write(connection.ws, { ...frame, seq: seqs[index] }); });
    return (seqs.at(-1) ?? invariantFailure("Expected seqs.at"));
  }

  private badge(deviceId: string) {
    const connection = this.live.get(deviceId);
    if (connection?.ready) this.write(connection.ws, { t: "badge", waiting: this.store.waiting(deviceId) });
  }

  private waitForAck(deviceId: string, seq: number): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const waiting = this.waiters.get(deviceId) ?? new Set<Waiter>();
    this.waiters.set(deviceId, waiting);
    const waiter: Waiter = {
      seq,
      resolve: acked => {
        clearTimeout(timer);
        waiting.delete(waiter);
        resolve(acked);
      },
    };
    const timer = setTimeout(() => waiter.resolve(false), this.options.settings.ackTimeoutMs);
    waiting.add(waiter);
    return promise;
  }

  // adapter.send()

  async ring(offer: CallOffer): Promise<boolean> {
    if (this.stopped || (this.call && !this.call.answered && this.call.offer.expiresAt > this.now())) return false;
    const target = [...this.live.values()].filter(connection => connection.ready && (!offer.remoteOnly || connection.remote))
      .sort((a, b) => b.lastIn - a.lastIn)[0];
    if (!target) return false;
    const call = { device: target.device.id, offer, remote: target.remote, answered: false };
    this.call = call;
    const result = await this.send({
      key: offer.key, conversation: call.device, text: offer.text,
      incomingCall: { expiresAt: offer.expiresAt, tone: offer.tone, opener: offer.opener, questions: offer.questions },
    });
    if (!result.ok && this.call === call) this.call = undefined;
    return result.ok;
  }

  respondToCall(device: string, key: string, answer: boolean): string | boolean {
    const call = this.call;
    if (!call || call.device !== device || call.offer.key !== key || call.offer.expiresAt <= this.now()) return false;
    if (answer) {
      const url = call.offer.accept(call.remote);
      if (url) call.answered = true;
      return url ?? false;
    }
    this.call = undefined;
    call.offer.decline();
    return true;
  }

  send(m: OutboundMessage): Promise<SendResult> {
    if (this.stopped) return Promise.resolve(network("手机通道已停止。"));
    const flight = `${m.conversation}\n${m.key}`;
    const running = this.inflight.get(flight);
    if (running) return running;
    const work = this.deliver(m).finally(() => this.inflight.delete(flight));
    this.inflight.set(flight, work);
    return work;
  }

  private async deliver(m: OutboundMessage): Promise<SendResult> {
    const device = this.store.device(m.conversation);
    if (!device) return { ok: false, reason: "auth", detail: "这台手机没有配对或已解除配对。" };
    const record = this.store.sendRecord(device.id, m.key);
    if (record?.state === "acked") return { ok: true, messageIds: JSON.parse(record.messageIds) };
    if (!this.live.has(device.id)) return network("手机不在线。");

    const at = new Date(this.now()).toISOString();
    const outcome = approvalOutcome(m);
    let frames: DurableFrame[];
    if (m.presentation?.kind === "approval" && !outcome) {
      frames = [approvalFrame(m, at)];
    } else {
      const attachments: HostAttachment[] = [];
      for (const attachment of m.attachments ?? []) {
        try {
          const row = await this.options.files.publish(device.id, attachment);
          attachments.push({ id: row.id, kind: row.kind, mime: row.mime, ...(row.name ? { name: row.name } : {}), size: row.size });
        } catch {
          return { ok: false, reason: "unsupported", detail: "有个附件读不到，没有发出。" };
        }
      }
      frames = deliverFrames(m, attachments, MAX_TEXT_LENGTH, at);
      if (outcome && this.store.isApproval(device.id, outcome.key)) {
        this.store.closeApproval(device.id, outcome.key);
        frames.unshift({ t: "approval-state", key: outcome.key, state: outcome.state });
      }
    }
    if (this.stopped) return network("手机通道已停止。");
    if (!this.live.has(device.id)) return network("手机不在线。");
    this.clearTyping(device.id);
    const messageIds = frames.flatMap(frame => frame.t === "approval-state" ? [] : [frame.key]);
    const last = this.push(device.id, frames, m.key, { messageIds });
    if (frames.some(frame => frame.t !== "deliver")) this.badge(device.id);
    if (await this.waitForAck(device.id, last)) {
      if (m.topic !== undefined) this.store.rememberTopic(device.id, m.topic, messageIds[0]);
      return { ok: true, messageIds };
    }
    // An ack racing the timeout still wins: only a pending send is withdrawn.
    if (!this.store.withdraw(device.id, m.key)) return { ok: true, messageIds };
    this.badge(device.id);
    return network(this.stopped ? "手机通道已停止。" : "手机没有及时确认收到，已撤回。");
  }

  // Status frames

  typing(deviceId: string) {
    const connection = this.live.get(deviceId);
    if (!connection?.ready) return;
    this.write(connection.ws, { t: "status", typing: true });
    clearTimeout(this.typingTimers.get(deviceId));
    const timer = setTimeout(() => this.clearTyping(deviceId), 6_000);
    timer.unref();
    this.typingTimers.set(deviceId, timer);
  }

  private clearTyping(deviceId: string) {
    const timer = this.typingTimers.get(deviceId);
    if (!timer) return;
    clearTimeout(timer);
    this.typingTimers.delete(deviceId);
    const connection = this.live.get(deviceId);
    if (connection?.ready) this.write(connection.ws, { t: "status", typing: false });
  }

  // Housekeeping

  /** Closes the live connection of a device whose token was replaced or revoked. */
  revalidate(deviceId: string) {
    const connection = this.live.get(deviceId);
    if (connection && !this.store.tokenMatches(deviceId, connection.tokenHash)) {
      this.live.delete(deviceId);
      this.fail(connection.ws, "unauthorized", "这台手机已解除配对或重新配对");
      this.report();
    }
  }

  private tick() {
    if (this.stopped) return;
    const now = this.now();
    const { pingAfterMs, deadAfterMs } = this.options.settings;
    for (const [deviceId, connection] of this.live) {
      try {
        this.revalidate(deviceId);
      } catch {
        continue;
      }
      if (this.live.get(deviceId) !== connection) continue;
      if (now - connection.lastIn >= deadAfterMs) {
        this.history.end(connection.linkId, connection.lastIn, now, "heartbeat_timeout");
        connection.ws.terminate();
      } else if (now - Math.max(connection.lastIn, connection.lastPing) >= pingAfterMs) {
        connection.lastPing = now;
        this.write(connection.ws, { t: "ping", ts: now });
      }
    }
    // A device paired or revoked by the pa-app-pair command changes the reported state.
    try { this.report(); } catch { /* the store may be closing */ }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    for (const timer of this.typingTimers.values()) clearTimeout(timer);
    this.typingTimers.clear();
    for (const waiting of this.waiters.values()) for (const waiter of [...waiting]) waiter.resolve(false);
    this.waiters.clear();
    for (const c of this.live.values()) this.history.end(c.linkId, c.lastIn, this.now(), "host_stop", CLOSE.goingAway);
    const closed = [...this.sockets].map(ws => new Promise<void>(resolve => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once("close", () => resolve());
      if (ws.readyState === WebSocket.OPEN) ws.close(CLOSE.goingAway, "stopping");
    }));
    const deadline = new Promise<void>(resolve => setTimeout(resolve, 1_000).unref());
    await Promise.race([Promise.all(closed), deadline]);
    for (const ws of this.sockets) ws.terminate();
    this.sockets.clear();
    this.live.clear();
    await Promise.allSettled(this.inflight.values());
    this.wss.close();
    this.sink = undefined;
  }
}

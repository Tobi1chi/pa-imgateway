import { AsyncLocalStorage } from "node:async_hooks";
import { generateReqId, WSClient, type WeComMediaType, type WsConnectionManager, type WsFrame } from "@wecom/aibot-node-sdk";
import { credentialsHelp, type Options } from "./config.ts";
import type { IncomingFrame } from "./protocol.ts";
import { Serial } from "./serial.ts";
import type { ChannelSink } from "./types.ts";

type State = Parameters<ChannelSink["state"]>[0];

export const authCodes = new Set([853000, 40001, 846601]);
export const passiveRejections = new Set([846604, 846605, 846606, 846608]);

export class WireError extends Error {
  written: boolean;
  code?: number;
  constructor(message: string, written: boolean, code?: number) {
    super(message);
    this.written = written;
    this.code = code;
  }
}

type Attempt = {
  manager: WsConnectionManager;
  client: WSClient;
  lateAcks: Map<string, { grace: Promise<void>; release: () => void }>;
  ready: boolean;
};

interface UploadAttempt { written: boolean; chunks: Map<number, WireError> }

// SDK 1.0.7 calls these fields by name. The bridge also marks which queued frames actually reached ws.send.
function sdkManager(client: WSClient): WsConnectionManager {
  return (client as unknown as { wsManager: WsConnectionManager }).wsManager;
}

export class Wire {
  options: Options;
  callbacks: { state: (state: State) => void; receive: (frame: IncomingFrame) => void };
  state?: State;
  current?: Attempt;
  running = false;
  retry?: ReturnType<typeof setTimeout>;
  handshake?: ReturnType<typeof setTimeout>;
  failures = 0;
  serial = new Serial();
  uploadContext = new AsyncLocalStorage<UploadAttempt>();

  constructor(options: Options, callbacks: Wire["callbacks"]) {
    this.options = options;
    this.callbacks = callbacks;
  }

  report(state: State) {
    if (this.state?.status === state.status) return;
    this.state = state;
    this.options.log(state.status === "connected" ? "info" : "warn", state.detail ?? "企业微信已连接。");
    this.callbacks.state(state);
  }

  start() {
    this.running = true;
    this.connect();
  }

  connect() {
    if (!this.running) return;
    const { botId, secret, timings, wsUrl } = this.options;
    // The SDK handles transport and heartbeats. Retry scheduling lives here so all failures share one policy.
    const client = new WSClient({
      botId, secret, wsUrl, heartbeatInterval: timings.heartbeatMs,
      maxReconnectAttempts: 0, maxAuthFailureAttempts: 0,
      wsOptions: { handshakeTimeout: Math.max(100, timings.ackTimeoutMs) },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    const manager = sdkManager(client);
    (manager as unknown as { replyAckTimeout: number }).replyAckTimeout = timings.ackTimeoutMs;
    const link: Attempt = { manager, client, lateAcks: new Map(), ready: false };
    this.current = link;

    // The SDK only exposes callbacks, so intercept late ACKs before its req_id matching.
    const receiver = manager as unknown as { handleFrame: (frame: WsFrame) => void };
    const handleFrame = receiver.handleFrame.bind(manager);
    receiver.handleFrame = frame => {
      const id = frame.headers?.req_id;
      const late = id && link.lateAcks.get(id);
      if (late && typeof frame.errcode === "number" &&
          frame.cmd !== "aibot_msg_callback" && frame.cmd !== "aibot_event_callback") {
        link.lateAcks.delete(id);
        late.release();
        return;
      }
      handleFrame(frame);
    };

    const rawSend = manager.send.bind(manager);
    const rawReply = manager.sendReply.bind(manager);
    const writes = new Map<string, () => void>();
    manager.send = frame => {
      rawSend(frame);
      writes.get(frame.headers.req_id)?.();
    };
    manager.sendReply = (id: string, body: unknown, cmd?: string) => {
      let written = false;
      const context = this.uploadContext.getStore();
      const chunk = (body as { chunk_index?: number } | undefined)?.chunk_index;
      writes.set(id, () => {
        written = true;
        if (context) context.written = true;
      });
      return rawReply(id, body, cmd).then(ack => {
        if (chunk !== undefined) context?.chunks.delete(chunk);
        return ack;
      }).catch((error: unknown) => {
        const ack = error as Partial<WsFrame> | null;
        const code = ack?.errcode;
        const detail = code === undefined
          ? (written ? "企业微信没有确认这次发送。" : "企业微信连接不可用。")
          : `企业微信拒绝了请求（${code}）：${ack?.errmsg ?? "无错误说明"}`;
        const failure = new WireError(this.clean(detail), written, code);
        if (this.current === link && written && cmd?.startsWith("aibot_respond_") &&
            error instanceof Error && error.message.startsWith("Reply ack timeout")) {
          let release!: () => void;
          const grace = new Promise<void>(resolve => { release = resolve; });
          const timer = setTimeout(release, timings.ackTimeoutMs);
          link.lateAcks.set(id, { grace, release: () => { clearTimeout(timer); release(); } });
        }
        if (chunk !== undefined) context?.chunks.set(chunk, failure);
        if (code !== undefined && authCodes.has(code) && this.current === link) this.credentialsFailed(code);
        throw failure;
      }).finally(() => { writes.delete(id); });
    };

    manager.onAuthenticated = () => {
      if (this.current !== link) return;
      clearTimeout(this.handshake);
      link.ready = true;
      this.failures = 0;
      this.report({ status: "connected" });
    };
    manager.onDisconnected = () => {
      if (this.current === link) this.retryNetwork();
    };
    manager.onError = error => {
      if (this.current !== link) return;
      const code = /^Authentication failed: [\s\S]* \(code: (\d+)\)$/.exec(error.message)?.[1];
      if (code && authCodes.has(Number(code))) this.credentialsFailed(Number(code));
      else if (!link.ready) this.retryNetwork();
    };
    manager.onServerDisconnect = () => {
      if (this.current !== link) return;
      clearTimeout(this.handshake);
      this.current = undefined;
      for (const late of link.lateAcks.values()) late.release();
      this.running = false;
      this.report({ status: "failed", detail: "另一个程序用同一机器人连上了。请关掉那个程序，再重启 PA。" });
    };
    manager.onMessage = frame => {
      if (this.current !== link) return;
      try {
        this.callbacks.receive(frame as IncomingFrame);
      } catch {
        this.options.log("error", "企业微信入站回调处理失败。");
      }
    };
    this.handshake = setTimeout(() => {
      if (this.current === link && !link.ready) this.retryNetwork();
    }, Math.max(100, timings.ackTimeoutMs));
    client.connect();
  }

  clean(message: string) {
    const secret = this.options.secret;
    return secret ? message.replaceAll(secret, "[已隐藏]") : message;
  }

  closeLink() {
    clearTimeout(this.handshake);
    const link = this.current;
    this.current = undefined;
    if (link) for (const late of link.lateAcks.values()) late.release();
    link?.client.disconnect();
  }

  retryNetwork() {
    this.closeLink();
    if (!this.running) return;
    const ms = Math.min(30_000, this.options.timings.reconnectBaseMs * 2 ** Math.min(this.failures++, 30));
    this.report({ status: "reconnecting", detail: "企业微信连接中断，正在重试。" });
    this.retry = setTimeout(() => this.connect(), ms);
  }

  credentialsFailed(code: number) {
    this.closeLink();
    clearTimeout(this.retry);
    if (!this.running) return;
    const reason = code === 846601 ? "机器人未开启长连接模式" : "机器人凭证校验失败";
    this.report({ status: "needs-login", detail: `${reason}（${code}）。${credentialsHelp}` });
    this.retry = setTimeout(() => this.connect(), this.options.timings.authRetryMs);
  }

  stop() {
    this.running = false;
    clearTimeout(this.retry);
    this.closeLink();
  }

  unavailable() {
    return new WireError(this.state?.status === "needs-login" ? (this.state.detail ?? credentialsHelp) : "企业微信尚未连上。",
      false, this.state?.status === "needs-login" ? 853000 : undefined);
  }

  send(cmd: string, body: unknown, reqId = generateReqId(cmd), beforeWrite?: () => boolean, onWrite?: () => void) {
    const submitted = this.current;
    return this.serial.run(reqId, async () => {
      if (!submitted?.ready || this.current !== submitted) throw this.unavailable();
      const late = submitted.lateAcks.get(reqId);
      if (late) await late.grace;
      if (this.current !== submitted || !submitted.manager.isConnected) throw this.unavailable();
      // ACKs carry no sequence number. An undrained ACK remains ambiguous even after the grace period.
      if (submitted.lateAcks.has(reqId)) throw new WireError("上一帧回执仍未到达，暂时无法确认这次回复。", false, -1);
      if (beforeWrite && !beforeWrite()) throw new WireError("企业微信回调的回复时间已过。", false, 846604);
      onWrite?.();
      return submitted.manager.sendReply(reqId, body, cmd);
    });
  }

  async upload(buffer: Buffer, type: WeComMediaType, filename: string) {
    const link = this.current;
    if (!link?.ready) throw this.unavailable();
    const ctx: UploadAttempt = { written: false, chunks: new Map() };
    try {
      return await this.uploadContext.run(ctx, () => link.client.uploadMedia(buffer, { type, filename }));
    } catch (error) {
      const failure = error instanceof WireError ? error : [...ctx.chunks.values()].find(item => item.code !== undefined);
      throw new WireError(failure?.message ?? "企业微信没有确认素材上传。稍后可以重试。",
        ctx.written, failure?.code);
    }
  }
}

import { Agent as HttpAgent, type ClientRequest, type RequestOptions } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import type { FeishuOptions, ChannelSink } from "./types.ts";
import { obj } from "./inbound.ts";
import { loginDetail, sdkDomain, sdkTransport, silentLogger, transport } from "./http.ts";
import { transportCode, type Diagnostics, type Issue } from "./diagnostics.ts";

type State = Parameters<ChannelSink["state"]>[0];
type Handlers = {
  message(data: unknown): void;
  action(data: unknown): { toast: { type: "success"; content: string } } | undefined;
  persistenceFailure(): void;
};
type Socket = { once(event: "close", handler: () => void): void };

// Pinned SDK 1.77.0 does not expose the socket or the promise from start().
// Capture its attempt promise so stop can wait for cleanup, and observe close
// without taking over framing, acknowledgements, heartbeat, or dispatch.
interface SdkConnection {
  reConnect(start?: boolean): Promise<void>;
  agent?: HttpAgent | HttpsAgent;
  eventDispatcher?: EventDispatcher;
  wsConfig: { getWSInstance(): Socket | null };
}

const badCredentials = new Set([401, 403, 514, 10003, 10005, 10014, 10015, 20002, 99991661, 99991663, 99991668, 99991672]);
const transientDiscovery = new Set([1, 429, 1000040343, 1000040350]);
const loginHint = /(?:app\s*(?:id|secret)|(?:app|bot)[^.!。]*(?:disabled|inactive|unauthorized)|permission|forbidden|长连接[^。]*(?:未启用|权限|未开启)|应用[^。]*(?:停用|禁用))/i;
const ignore = () => undefined;
const commonAppId = /^cli_[0-9a-f]{16}$/i;

class Dispatcher extends EventDispatcher {
  override async invoke(data: object, params?: { needCheck?: boolean }): Promise<unknown> {
    const raw = obj(data);
    if (!raw.schema && (raw.action || obj(raw.event).action)) {
      return super.invoke({
        schema: "2.0",
        header: { event_type: "card.action.trigger" },
        event: { ...raw, ...obj(raw.event) },
      }, params);
    }
    return super.invoke(data, params);
  }
}

export class Connection {
  private readonly options: FeishuOptions;
  private readonly handlers: Handlers;
  private readonly signal: AbortSignal;
  private readonly diagnostics: Diagnostics;
  private readonly dispatcher: EventDispatcher;
  private readonly first = Promise.withResolvers<void>();
  private ws?: WSClient;
  private job?: Promise<void>;
  private agent?: HttpAgent | HttpsAgent;
  private retry?: NodeJS.Timeout;
  private failures = 0;
  private status?: State["status"];

  constructor(options: FeishuOptions, signal: AbortSignal, diagnostics: Diagnostics, handlers: Handlers) {
    this.options = options;
    this.handlers = handlers;
    this.signal = signal;
    this.diagnostics = diagnostics;
    const durable = <T>(fn: () => T): T => {
      try {
        return fn();
      } catch (error) {
        if (!signal.aborted) handlers.persistenceFailure();
        throw error;
      }
    };
    this.dispatcher = new Dispatcher({ logger: silentLogger }).register({
      "im.message.receive_v1": (event: unknown) => durable(() => handlers.message(event)),
      "card.action.trigger": (event: unknown) => durable(() => handlers.action(event)),
      "im.message.recalled_v1": ignore,
      "im.message.reaction.created_v1": ignore,
      "im.message.reaction.deleted_v1": ignore,
    });
    this.dispatcher.unregister("app_ticket");
  }

  start(): Promise<void> {
    this.connect();
    return this.first.promise;
  }

  async stop(): Promise<void> {
    clearTimeout(this.retry);
    this.ws?.close({ force: true });
    this.agent?.destroy();
    this.first.resolve();
    await this.job;
  }

  private report(state: State): void {
    if (this.signal.aborted) return;
    this.first.resolve();
    if (state.status === this.status) return;
    this.status = state.status;
    this.diagnostics.connection(state);
  }

  private connect(): void {
    if (this.signal.aborted) return;
    const { config, timeouts } = this.options;
    const httpMs = timeouts?.httpMs ?? 5_000;
    const http = transport(this.signal, httpMs);
    let category: State["status"] | undefined;
    let attemptReported = false;
    let handshakeTimedOut = false;
    const handshake: Issue = {};
    const discoveryFailure = (issue: Issue) => {
      attemptReported = true;
      this.diagnostics.failed("discovery", issue);
    };
    const handshakeFailure = (error?: unknown) => {
      if (attemptReported) return;
      attemptReported = true;
      const code = handshakeTimedOut ? "timeout" : handshake.transportCode ?? transportCode(error);
      this.diagnostics.failed("handshake", { ...handshake, transportCode: code });
    };

    // Capture authentication failures at both discovery and upgrade. Use the
    // endpoint's scheme to pick an agent once discovery has provided its URL.
    const observeHandshake = (request: ClientRequest) => {
      request.once("response", response => {
        const code = Number(response.headers["handshake-autherrcode"]);
        handshake.code = code;
        handshake.status = response.statusCode;
        if (badCredentials.has(response.statusCode ?? 0) || badCredentials.has(code)) category = "needs-login";
      });
      request.once("error", error => {
        handshake.transportCode = transportCode(error);
      });
    };
    http.interceptors.request.use(request => ({ ...request, timeout: httpMs }));
    http.interceptors.response.use(response => {
      this.signal.throwIfAborted();
      const body = obj(response.data);
      const code = Number(body.code);
      const data = obj(body.data);
      if (code !== 0) {
        discoveryFailure({ code, status: response.status });
        category = badCredentials.has(code) || loginHint.test(String(body.msg ?? "")) ? "needs-login" :
          transientDiscovery.has(code) ? "reconnecting" : "failed";
        return { code, data } as never;
      }
      const endpoint = typeof data.URL === "string" ? URL.parse(data.URL) : null;
      if (!endpoint || !["ws:", "wss:"].includes(endpoint.protocol)) {
        category = "failed";
        discoveryFailure({ status: response.status, transportCode: "BAD_RESPONSE" });
        throw new Error("飞书返回了无效的长连接地址。");
      }
      this.agent = endpoint.protocol === "wss:" ? new HttpsAgent() : new HttpAgent();
      const agent = this.agent as typeof this.agent & {
        addRequest(request: ClientRequest, options: RequestOptions): void;
      };
      const add = agent.addRequest.bind(agent);
      agent.addRequest = (request, options) => {
        observeHandshake(request);
        add(request, options);
      };
      // SDK reads the agent at handshake time. This keeps both ws and wss
      // cancellable even if the discovery origin and the socket differ.
      sdk.agent = this.agent;
      const settings = obj(data.ClientConfig);
      return { code, data: { ...data, ClientConfig: { ...settings, PingInterval: Math.max(1, Number(settings.PingInterval) || 120) } } } as never;
    }, error => {
      const code = Number(error.response?.data?.code);
      if (badCredentials.has(Number(error.response?.status)) || badCredentials.has(code) ||
          loginHint.test(String(error.response?.data?.msg ?? ""))) category = "needs-login";
      discoveryFailure({ code, status: Number(error.response?.status), transportCode: transportCode(error) });
      throw error;
    });
    const ws = new WSClient({
      appId: config.appId, appSecret: config.appSecret, domain: sdkDomain(config),
      httpInstance: sdkTransport(http), autoReconnect: false, handshakeTimeoutMs: httpMs,
      logger: {
        ...silentLogger,
        error: (args: unknown) => {
          // The pinned SDK's watchdog reports a timeout before terminating the socket.
          if (Array.isArray(args) && args[0] === "[ws]" && args[1] === `handshake timeout after ${httpMs}ms`) {
            handshakeTimedOut = true;
          }
        },
      },
      wsConfig: { pingTimeout: 15 },
      onReady: () => {
        if (this.signal.aborted) return;
        this.failures = 0;
        sdk.wsConfig.getWSInstance()?.once("close", () => this.lost(ws));
        this.report({ status: "connected" });
      },
      onError: () => {
        if (this.signal.aborted) return;
        handshakeFailure();
        if (category === "needs-login" || category === "failed") {
          ws.close({ force: true });
          this.agent?.destroy();
          const detail = category === "needs-login" ? loginDetail :
            "飞书拒绝建立长连接，请检查应用版本、接收方式和服务地址。";
          const hint = commonAppId.test(config.appId) ? "" : " 此 App ID 的格式较少见，请核对开发者后台中的值。";
          this.report({ status: category, detail: detail + hint });
        } else {
          this.lost(ws);
        }
      },
    });
    this.ws = ws;
    const sdk = ws as unknown as SdkConnection;
    const reconnect = sdk.reConnect.bind(ws);
    sdk.reConnect = (starting = false) => {
      const job = reconnect(starting);
      if (starting) this.job = job.catch(error => {
        handshakeFailure(error);
        this.lost(ws);
      });
      return job;
    };
    if (commonAppId.test(config.appId)) {
      void ws.start({ eventDispatcher: this.dispatcher });
    } else {
      // SDK 1.77.0 start() silently ignores other ID formats. Fresh clients
      // already have their cache sweep initialized; use the same connection
      // attempt and dispatcher while leaving credential validation to Feishu.
      sdk.eventDispatcher = this.dispatcher;
      void sdk.reConnect(true);
    }
  }

  private lost(ws: WSClient): void {
    if (this.signal.aborted || this.ws !== ws) return;
    this.ws = undefined;
    ws.close({ force: true });
    this.agent?.destroy();
    this.report({ status: "reconnecting", detail: "飞书长连接暂时断开，正在重新连接。" });
    if (this.signal.aborted) return;
    const base = this.options.timeouts?.reconnectMs ?? 1_000;
    const delay = Math.min(60_000, base * 2 ** Math.min(this.failures++, 16));
    this.retry = setTimeout(() => this.connect(), delay);
  }
}

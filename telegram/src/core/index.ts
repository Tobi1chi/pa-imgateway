import { loginDetail, validToken } from "./config.ts";
import { Sender } from "./outbound.ts";
import { poll } from "./polling.ts";
import { StateStoreError, Store } from "./store.ts";
import { TelegramTransport } from "./transport.ts";
import type { ChannelAdapter, ChannelSink, SendResult, TelegramAdapterOptions } from "./types.ts";

export { loadConfig } from "./config.ts";
export type * from "./types.ts";

type State = Parameters<ChannelSink["state"]>[0];

export function createTelegramAdapter(options: TelegramAdapterOptions): ChannelAdapter & Required<Pick<ChannelAdapter, "typing" | "edit">> & { id: "telegram" } {
  const tokenOk = validToken(options.config.token);
  const scope = tokenOk ? options.config.token.split(":", 1)[0] : "";
  const login = loginDetail(options.stateDir);
  let transport: TelegramTransport | undefined;
  let configurationError: string | undefined;
  if (tokenOk) {
    try {
      transport = new TelegramTransport(options);
    } catch (error) {
      configurationError = error instanceof Error ? error.message : "Telegram 的连接配置有误。";
    }
  }

  function newSession() {
    const controller = new AbortController();
    const pollController = new AbortController();
    const deliveryController = new AbortController();
    let database: Store | undefined;
    let sink: ChannelSink | undefined;
    let last: State | undefined;
    let unavailable = !tokenOk;
    let pollTask: Promise<void> | undefined;
    let stopping: Promise<void> | undefined;

    const store = () => {
      try {
        database ??= new Store(options.stateDir);
        return database;
      } catch {
        throw new StateStoreError();
      }
    };
    const warn = (message: string) => options.logger?.warn(message);
    const state = (current: State) => {
      if (controller.signal.aborted || !sink || (unavailable && current.status !== "needs-login")) return;
      if (last?.status === current.status && last.detail === current.detail) return;
      last = current;
      try {
        sink.state(current);
      } catch {
        warn("通道网关没收下 Telegram 状态更新。");
      }
    };
    const needsLogin = () => {
      unavailable = true;
      pollController.abort();
      state({ status: "needs-login", detail: login });
    };
    const sender = transport && new Sender({
      transport, stateDir: options.stateDir, scope, signal: controller.signal, store, needsLogin,
      authorized: () => !unavailable,
    });

    const unavailableResult = (): SendResult => unavailable
      ? { ok: false, reason: "auth", detail: login }
      : { ok: false, reason: "network", detail: configurationError ?? "Telegram 通道已停止。" };

    return {
      start(next: ChannelSink) {
        if (sink) return;
        sink = next;
        if (unavailable) needsLogin();
        else if (!transport) state({ status: "failed", detail: configurationError });
        else {
          const signal = AbortSignal.any([controller.signal, pollController.signal]);
          pollTask = poll({
            transport, stateDir: options.stateDir, scope, store, sink, signal, state, needsLogin, warn,
            deliverySignal: deliveryController.signal,
          }).catch(() => {
            state({ status: "failed", detail: "Telegram 通道运行中断，请检查状态目录后重启通道。" });
          });
        }
      },
      stop() {
        if (stopping) return stopping;
        controller.abort();
        transport?.close();
        const drained = Promise.allSettled([pollTask, sender?.drained()]).then(() => {
          database?.close();
        });
        const grace = setTimeout(() => deliveryController.abort(), 1_500);
        stopping = new Promise<void>(resolve => {
          const deadline = setTimeout(resolve, 1_800);
          void drained.then(resolve, () => {
            options.logger?.error("没能关闭 Telegram 状态库。");
            resolve();
          }).finally(() => clearTimeout(deadline));
        }).finally(() => {
          clearTimeout(grace);
          deliveryController.abort();
          sink = undefined;
        });
        return stopping;
      },
      get stopping() { return stopping; },
      send: (message: Parameters<ChannelAdapter["send"]>[0]) =>
        controller.signal.aborted || !sender ? Promise.resolve(unavailableResult()) : sender.send(message),
      edit: (...args: Parameters<NonNullable<ChannelAdapter["edit"]>>) =>
        unavailable || controller.signal.aborted || !sender ? Promise.resolve(unavailableResult()) : sender.edit(...args),
      typing: (conversation: string) => unavailable ? Promise.resolve() : sender?.typing(conversation) ?? Promise.resolve(),
    };
  }

  let session = newSession();

  return {
    id: "telegram",
    capabilities: {
      markdown: true, buttons: true, edit: true, typing: true, threads: true,
      inbound: ["text", "image", "voice", "file"],
      outbound: ["text", "image", "voice", "file"],
      maxTextLength: 4096,
      proactive: { mode: "always" },
      idempotentSend: true,
    },
    async start(sink) {
      const previous = session;
      if (previous.stopping) {
        await previous.stopping;
        if (session === previous) session = newSession();
      }
      session.start(sink);
    },
    stop: () => session.stop(),
    send: message => session.send(message),
    edit: (...args) => session.edit(...args),
    typing: conversation => session.typing(conversation),
  };
}

import { Connection } from "./connection.ts";
import { Diagnostics } from "./diagnostics.ts";
import { FeishuHttp, loginDetail } from "./http.ts";
import { Outbound, stopped } from "./outbound.ts";
import { MAX_TEXT_LENGTH } from "./render.ts";
import { Store } from "./store.ts";
import { Typing } from "./typing.ts";
import { Worker } from "./worker.ts";
import type { ChannelAdapter, ChannelSink, FeishuOptions } from "./types.ts";

export { loadFeishuConfig } from "./config.ts";
export { renderOutbound } from "./render.ts";
export type * from "./types.ts";

export function createFeishuAdapter(opts: FeishuOptions): ChannelAdapter & Required<Pick<ChannelAdapter, "typing" | "edit">> {
  const options = { ...opts, config: { ...opts.config } };
  const { config, dataDir, log, timeouts } = options;
  const account = config.account ?? config.appId;
  const httpMs = timeouts?.httpMs ?? 5_000;
  type State = Parameters<ChannelSink["state"]>[0];

  interface Session {
    controller: AbortController;
    typingController: AbortController;
    store: Store;
    worker: Worker;
    outbound: Outbound;
    typing: Typing;
    connection: Connection;
    start: Promise<void>;
  }
  let session: Session | undefined;
  let stopping: Promise<void> | undefined;
  const report = (sink: ChannelSink, state: State) => {
    try {
      sink.state(state);
    } catch {
      log?.("warn", "宿主暂时无法接收飞书连接状态。");
    }
  };

  return {
    id: "feishu",
    capabilities: {
      markdown: true, buttons: true, edit: true, typing: true, threads: true,
      inbound: ["text", "image", "voice", "file"], outbound: ["text", "image", "voice", "file"],
      maxTextLength: MAX_TEXT_LENGTH, proactive: { mode: "always" }, idempotentSend: true, editNeedsPartial: true,
    },
    async start(sink) {
      if (stopping) await stopping;
      if (session) return session.start;
      if (!config.appId.trim() || !config.appSecret.trim()) {
        report(sink, { status: "needs-login", detail: loginDetail });
        return;
      }
      let store: Store;
      try {
        store = new Store(dataDir, account);
      } catch {
        report(sink, { status: "failed", detail: "无法打开飞书 SQLite 队列，请检查数据目录的权限和剩余空间。" });
        return;
      }
      const controller = new AbortController();
      const typingController = new AbortController();
      const diagnostics = new Diagnostics(controller.signal, log, state => report(sink, state));
      const http = new FeishuHttp(config, controller.signal, httpMs, controller.signal, diagnostics, timeouts?.stallMs);
      const outbound = new Outbound(http, store, options);
      const typingHttp = new FeishuHttp(config, typingController.signal, httpMs, controller.signal, diagnostics);
      const typing = new Typing(typingHttp, store, config.typingEmoji ?? "Typing");
      const worker = new Worker(store, sink, http, typing, options);
      const connection = new Connection(options, controller.signal, diagnostics, {
        message: event => worker.onMessage(event),
        action: event => worker.onAction(event),
        persistenceFailure: () => log?.("error", "飞书事件写入队列失败，已要求平台重投。"),
      });
      const deferred = Promise.withResolvers<void>();
      session = { controller, typingController, store, worker, outbound, typing, connection, start: deferred.promise };
      worker.start();
      void connection.start().then(deferred.resolve, deferred.reject);
      return deferred.promise;
    },
    stop() {
      if (!session) return stopping ?? Promise.resolve();
      const active = session;
      session = undefined;
      active.controller.abort();
      const workerStopped = active.worker.stop();
      stopping = Promise.allSettled([active.connection.stop(), active.outbound.stop(), active.typing.stop(), workerStopped])
        .then(() => {
          active.typingController.abort();
          active.store.db.close();
        }).finally(() => { stopping = undefined; });
      return stopping;
    },
    async send(message) {
      const active = session;
      if (!active) return stopped();
      const result = await active.outbound.send(message);
      if (result.ok && !active.controller.signal.aborted) await active.typing.clear(message.conversation);
      return result;
    },
    edit(conversation, id, message) {
      return session?.outbound.edit(conversation, id, message) ?? Promise.resolve(stopped());
    },
    typing(conversation) {
      return session?.typing.show(conversation) ?? Promise.resolve();
    },
  };
}

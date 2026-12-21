import { CHANNEL, defaultAvatar, settings as resolveSettings } from "./config.ts";
import { Transfers } from "./transfers.ts";
import { FileStore } from "./files.ts";
import { agentInfo, httpRoutes, PATHS } from "./http.ts";
import { Hub, MAX_TEXT_LENGTH } from "./hub.ts";
import { Store } from "./store.ts";
import type { AppAdapterOptions, CallOffer, ChannelAdapter, ChannelSink, SendResult } from "./types.ts";

export interface AppAdapter extends ChannelAdapter {
  id: typeof CHANNEL;
  /** Removes a device: token, frame log, files and gateway binding. Its live connection closes with 4401. */
  revoke(deviceId: string): Promise<boolean>;
  ring(offer: CallOffer): Promise<boolean>;
}

export function createAppAdapter(options: AppAdapterOptions): AppAdapter {
  const now = options.now ?? Date.now;
  const settings = resolveSettings(options.config);
  const avatarPath = settings.avatarPath ?? defaultAvatar(options.stateDir);
  const logger = options.logger;

  function newSession() {
    let store: Store | undefined;
    let hub: Hub | undefined;
    let files: FileStore | undefined;
    let transfers: Transfers | undefined;
    let sink: ChannelSink | undefined;
    let stopping: Promise<void> | undefined;
    let failed: string | undefined;
    const disposers: Array<() => void> = [];
    let maintenance: NodeJS.Timeout | undefined;

    const prune = () => {
      if (!store || !files) return;
      try {
        transfers?.prune();
        void files.remove(store.prune(now(), settings.fileRetentionDays * 86_400_000));
      } catch {
        logger?.warn("清理手机通道的旧文件时出错。");
      }
    };

    return {
      get stopping() { return stopping; },
      start(next: ChannelSink) {
        if (sink || stopping) return;
        sink = next;
        try {
          store = new Store(options.stateDir);
          const withdrawn = store.withdrawStale();
          if (withdrawn) logger?.info(`撤回了 ${withdrawn} 条上次没等到确认的手机消息。`);
          files = new FileStore(options.stateDir, store, now);
          transfers = new Transfers(files);
          hub = new Hub({ store, files, settings, logger, now, agent: agentInfo(settings, avatarPath) });
          const live = hub;
          for (const route of httpRoutes({
            store, files, transfers, settings, avatarPath, binder: options.binder, logger, now,
            paired: device => { live.revalidate(device.id); live.report(); },
            respondToCall: (device, key, answer) => live.respondToCall(device, key, answer),
            startVoiceCall: options.startVoiceCall,
            startRemoteVoiceCall: options.startRemoteVoiceCall,
          })) disposers.push(options.webServer.register(route));
          disposers.push(options.webServer.registerUpgrade({ path: PATHS.ws, handler: (req, socket, head) => live.upgrade(req, socket, head) }));
          prune();
          maintenance = setInterval(prune, 3_600_000);
          maintenance.unref();
          hub.start(next);
        } catch (error) {
          failed = error instanceof Error ? error.message : "手机通道启动失败。";
          logger?.error(failed);
          for (const dispose of disposers.splice(0)) dispose();
          next.state({ status: "failed", detail: failed });
        }
      },
      stop() {
        stopping ??= (async () => {
          clearInterval(maintenance);
          for (const dispose of disposers.splice(0)) {
            try { dispose(); } catch { /* the web server may already be gone */ }
          }
          await hub?.stop();
          store?.close();
          sink = undefined;
        })();
        return stopping;
      },
      send(message: Parameters<ChannelAdapter["send"]>[0]): Promise<SendResult> {
        if (!hub || stopping) return Promise.resolve({ ok: false, reason: "network", detail: failed ?? "手机通道没有运行。" });
        return hub.send(message);
      },
      async typing(conversation: string) {
        if (!stopping) hub?.typing(conversation);
      },
      ring(offer: CallOffer) {
        return hub && !stopping ? hub.ring(offer) : Promise.resolve(false);
      },
      async revoke(deviceId: string) {
        if (!store || !hub || !files || stopping) return false;
        const { removed, files: paths } = store.removeDevice(deviceId);
        options.binder?.unbind(deviceId);
        hub.revalidate(deviceId);
        hub.report();
        await files.remove(paths);
        return removed;
      },
    };
  }

  let session = newSession();
  return {
    id: CHANNEL,
    capabilities: {
      markdown: true, buttons: true, edit: false, typing: true, threads: false,
      inbound: ["text", "image", "voice", "file"],
      outbound: ["text", "image", "voice", "file"],
      maxTextLength: MAX_TEXT_LENGTH,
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
    typing: conversation => session.typing(conversation),
    revoke: deviceId => session.revoke(deviceId),
    ring: offer => session.ring(offer),
  };
}

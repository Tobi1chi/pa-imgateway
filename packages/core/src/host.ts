import { Approvals } from "./approval.ts";
import { hostConfig } from "./config.ts";
import { Inbound } from "./inbound.ts";
import { Outbound, type ActiveAdapter } from "./outbound.ts";
import { retain } from "./retention.ts";
import { enqueue, HEARTBEAT_MS, NEVER, routeOf, Store, type Job, type Receipt } from "./store.ts";
import type { ChannelAdapter, ChannelHost, ChannelHostOptions, ChannelStatus } from "./types.ts";

// Remove once databases from the automatic relay have been retired.
function recoverLegacyDrafts(store: Store, now: number) {
  store.run(`UPDATE outbox SET state='cancelled',finishedAt=?,pinned=NULL WHERE state NOT IN ('sent','cancelled')
    AND json_extract(payload,'$.ephemeral')=1`, now);
  for (const draft of store.all<Receipt & { text: string }>(`SELECT r.*,json_extract(o.payload,'$.text') AS text
    FROM receipt r JOIN outbox o USING(key) WHERE o.key LIKE 'relay:%:stream%'
    AND NOT EXISTS (SELECT 1 FROM outbox f WHERE json_extract(f.payload,'$.finalizes')=r.key)`)) {
    const match = /^(.*):stream(?::(\d+))?$/.exec(draft.key);
    if (!match || store.get("SELECT 1 FROM outbox WHERE key IN (?,?)", match[1], `${match[1]}:part:${match[2] ?? 0}`)) continue;
    enqueue(store, { key: `${draft.key}:interrupted`, text: draft.text.replace(/…$/, ""), urgent: true,
      direct: true, destination: routeOf(draft), bypassWindow: true,
      edit: { messageId: draft.messageId, suffix: "（说到一半断了）" }, presentation: { kind: "reply" } }, now);
  }
}

const VALID_CHANNEL_ID = /^[a-z0-9][a-z0-9_-]*$/;

export function createChannelHost(opts: ChannelHostOptions): ChannelHost {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const config = hostConfig(opts.config);
  const store = new Store(opts.dataDir);
  const adapters = new Map<string, ActiveAdapter>();
  const unavailable = new Map<string, symbol>();
  const shutdown = new AbortController();
  const outbound = new Outbound(store, config, adapters, now, shutdown.signal, log, wake);
  const approvals = new Approvals(store, config, now, wake);
  const inbound = new Inbound(store, config, opts, outbound, approvals, now, wake, shutdown.signal);
  let maintenance: Promise<void> | undefined;
  let stopWork: Promise<void> | undefined;
  const stopping = new Set<Promise<void>>();

  function sweep() {
    inbound.sweep();
    approvals.sweep();
    heartbeat();
  }

  function heartbeat() {
    store.run("INSERT OR REPLACE INTO heartbeat VALUES (1,?)", now());
    for (const [id, entry] of adapters) {
      if (entry.adapter.capabilities.proactive.mode !== "window") continue;
      const open = outbound.candidates({ key: "", text: "", urgent: false, preferChannel: id })
        .some(t => t.channel === id && outbound.window(entry, t));
      store.run("UPDATE channel_status SET windowOpen=? WHERE id=?", Number(open), id);
    }
  }

  function startWork() {
    if (shutdown.signal.aborted) return;
    sweep();
    inbound.schedule();
    outbound.schedule();
  }

  function wake() {
    if (shutdown.signal.aborted) return;
    // Keep writes and acknowledgements separate from downstream I/O.
    queueMicrotask(() => {
      if (shutdown.signal.aborted) return;
      try { startWork(); }
      catch { log("error", "调度通道消息时 SQLite 出错"); }
    });
  }

  const submit = async (job: Job) => {
    if (shutdown.signal.aborted) return { delivered: false, reason: "stopped" };
    if (job.inReplyTo && !job.destination) {
      const destination = store.inboundSource(job.inReplyTo)?.destination;
      job = { ...job, destination, ...(destination && job.presentation?.kind === "reply" ? { retryFirst: true } : {}) };
    }
    enqueue(store, job, now());
    const before = outbound.result(job.key);
    if (before.delivered || before.reason === "uncertain" || before.reason === "failed") return before;
    startWork();
    await outbound.running.get(job.key);
    return shutdown.signal.aborted ? { delivered: false, reason: "queued" } : outbound.result(job.key);
  };

  store.run("UPDATE channel_status SET state='stopped',since=?,windowOpen=NULL WHERE state<>'stopped'", now());
  store.run("UPDATE attachment_gc SET readyAt=? WHERE readyAt=?", now(), NEVER);
  recoverLegacyDrafts(store, now());
  outbound.recover();
  approvals.recover();
  sweep();
  const timer = setInterval(() => {
    try {
      heartbeat();
      approvals.sweep();
      if (!maintenance) {
        maintenance = retain(store, opts.dataDir, config.retention, now(), shutdown.signal)
          .catch(() => log("warn", "清理通道历史时出错"))
          .finally(() => { maintenance = undefined; });
      }
    } catch {
      log("error", "写入通道心跳或审批状态失败");
    }
    wake();
  }, HEARTBEAT_MS);
  timer.unref();

  function setState(id: string, state: ChannelStatus["state"], detail?: string) {
    store.status({ id, state, detail, since: now() });
  }

  function stopAdapter(entry: ActiveAdapter) {
    const work = Promise.resolve().then(() => entry.adapter.stop()).catch(() => {
      log("warn", `通道 ${entry.adapter.id} 停止时出错`);
    });
    stopping.add(work);
    void work.finally(() => stopping.delete(work));
  }

  return {
    register(adapter) {
      if (shutdown.signal.aborted) throw new Error("通道网关已停止");
      const id = adapter.id;
      if (!VALID_CHANNEL_ID.test(id)) throw new Error(`通道 ID 无效：${id}`);
      if (adapters.has(id)) throw new Error(`通道 ${id} 已注册`);
      unavailable.delete(id);
      const entry: ActiveAdapter = { adapter, state: "starting" };
      adapters.set(id, entry);
      setState(id, "starting");
      const active = () => adapters.get(id) === entry && !shutdown.signal.aborted;
      const sink = {
        async message(message: Parameters<Inbound["message"]>[0]) {
          if (!active() || message.channel !== id) throw new Error("通道已停止或消息通道不匹配");
          await inbound.message(message);
        },
        async action(action: Parameters<Inbound["action"]>[0]) {
          if (!active() || action.channel !== id) throw new Error("通道已停止或操作通道不匹配");
          await inbound.action(action);
        },
        state(report: { status: "connected" | "reconnecting" | "needs-login" | "failed"; detail?: string }) {
          if (!active()) return;
          const previous = entry.state;
          entry.state = report.status;
          setState(id, report.status, report.detail);
          if (report.status === "connected" && previous !== "connected") store.reopen(now(), id);
          wake();
        },
      };
      const failed = () => {
        if (!active()) return;
        entry.state = "failed";
        setState(id, "failed", "启动失败");
      };
      try { void Promise.resolve(adapter.start(sink)).catch(failed); }
      catch { failed(); }
      return () => {
        if (!active()) return;
        adapters.delete(id);
        setState(id, "stopped");
        stopAdapter(entry);
        store.reopen(now(), id);
        wake();
      };
    },
    unavailable(id, detail) {
      if (!VALID_CHANNEL_ID.test(id)) throw new Error(`通道 ID 无效：${id}`);
      if (shutdown.signal.aborted || adapters.has(id)) return () => {};
      const owner = Symbol(id);
      unavailable.set(id, owner);
      setState(id, "unavailable", detail);
      return () => {
        if (unavailable.get(id) !== owner || shutdown.signal.aborted) return;
        unavailable.delete(id);
        setState(id, "stopped");
      };
    },
    status() { heartbeat(); return store.statuses(); },
    recipient: { id: "pa-imgateway", priority: 0, deliver: submit },
    deliver: submit,
    requestApproval: request => shutdown.signal.aborted ? Promise.resolve("cancelled") : approvals.request(request),
    pairing: {
      list: () => store.pairs(now()),
      confirm(code) { const result = store.confirm(code, now()); if (result.ok) wake(); return result; },
      bindings: () => store.bindings(),
      unbind: (channel, account, senderId) => store.unbind(channel, account, senderId),
    },
    resolveImRoute(to, inReplyTo) {
      const channels = [...new Set(store.bindings().map(binding => binding.channel))];
      if (!channels.length) return to ? { error: "还没有绑定任何通道" } : { web: true };
      if (!to) return { inReplyTo };
      if (channels.includes(to)) return { preferChannel: to };
      const targets = store.seenTargets();
      const qualified = (target: typeof targets[number]) => `${target.channel}:${target.conversation}`;
      const target = targets.find(target => qualified(target) === to) ?? targets.find(target => target.conversation === to);
      if (target) return { destination: routeOf(target) };
      return { error: `找不到目标 ${to}。可用通道 ${channels.join("、")}。可用会话 ${[...new Set(targets.map(qualified))].join("、") || "无"}` };
    },
    sendReply(d) {
      return submit({ ...d, urgent: false, retryFirst: d.destination ? true : undefined, presentation: { kind: "reply" } });
    },
    startTyping(inReplyTo) {
      const destination = config.typing && store.inboundSource(inReplyTo)?.destination;
      if (!destination) return () => {};
      let active = true;
      const typing = () => {
        const entry = adapters.get(destination.channel);
        if (entry?.state === "connected" && entry.adapter.capabilities.typing && entry.adapter.typing) {
          void Promise.resolve().then(() => {
            if (active) return entry.adapter.typing!(destination.conversation);
          }).catch(() => {});
        }
      };
      typing();
      const timer = setInterval(typing, 5000);
      timer.unref();
      return () => {
        active = false;
        clearInterval(timer);
      };
    },
    async reportTurnFailure(key, inReplyTo) {
      const source = store.inboundSource(inReplyTo);
      if (source?.destination && source.dispatch !== "agentmsg") {
        await submit({ key, destination: source.destination, direct: true, retryFirst: true, urgent: false,
          text: "刚才出了点岔子，没弄成。你再说一遍我重试？", presentation: { kind: "reply" } });
      }
    },
    async drain({ timeoutMs = 1000 } = {}) {
      if (shutdown.signal.aborted) return;
      startWork();
      if (timeoutMs <= 0) return;
      const deadline = Promise.withResolvers<false>();
      const timer = setTimeout(() => deadline.resolve(false), timeoutMs);
      try {
        while (!shutdown.signal.aborted) {
          const work = [...inbound.running.values(), ...outbound.running.values()];
          if (!work.length || !await Promise.race([Promise.all(work).then(() => true), deadline.promise])) return;
          startWork();
        }
      } finally {
        clearTimeout(timer);
      }
    },
    stop() {
      if (stopWork) return stopWork;
      shutdown.abort();
      outbound.stop();
      clearInterval(timer);
      approvals.stop();
      for (const [id, entry] of adapters) {
        setState(id, "stopped");
        stopAdapter(entry);
      }
      adapters.clear();
      for (const id of unavailable.keys()) setState(id, "stopped");
      stopWork = Promise.allSettled([maintenance, ...outbound.running.values(), ...inbound.ingress.values(), ...inbound.running.values(), ...stopping]).then(() => {
        store.run("DELETE FROM heartbeat");
        store.close();
      });
      return stopWork;
    },
  };
}

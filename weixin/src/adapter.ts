import { fail as invariantFailure } from "node:assert/strict";
import { readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { botRequest, checkBot, isAuth } from "./api.ts";
import {
  abortable, backoff, loadAccount, pause, readConfig, trustedUrl, weixinDir,
  type Logger, type WeixinAccount, type WeixinConfig,
} from "./config.ts";
import type { ChannelAdapter, ChannelSink } from "./contract.ts";
import { conversationOf, messageKey, translate } from "./inbound.ts";
import { createOutbound, needsLogin, stopped, type SendDiagnostic } from "./outbound.ts";
import { acquireLock, State } from "./state.ts";

interface AdapterOptions {
  dataDir: string;
  config?: Partial<WeixinConfig>;
  logger?: Logger;
  now?: () => number;
}

const staleDetail = "微信登录已失效，请运行 pa-weixin login 重新扫码。";
const loginDetail = "微信尚未登录，请运行 pa-weixin login 扫码。";
const lockDetail = "无法取得微信通道锁，请检查是否已有通道实例在运行以及数据目录权限。";

export function readActiveAccount(dataDir: string, config: WeixinConfig): WeixinAccount | undefined {
  const account = loadAccount(dataDir);
  if (!account) return;
  if (account.baseUrl === config.apiBaseUrl) return account;
  const baseUrl = trustedUrl(account.baseUrl, config);
  if (baseUrl) return { ...account, baseUrl };
}

async function pruneMedia(dir: string, days: number, now: number): Promise<void> {
  if (days <= 0) return;
  const before = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  for (const date of await readdir(dir, { withFileTypes: true })) {
    if (!date.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(date.name) || date.name >= before) continue;
    const path = join(dir, date.name);
    for (const file of await readdir(path, { withFileTypes: true })) {
      if (file.isFile()) await unlink(join(path, file.name));
    }
    await rmdir(path);
  }
}

type Outbound = ReturnType<typeof createOutbound>;

export function createWeixinAdapter(options: AdapterOptions): ChannelAdapter & Required<Pick<ChannelAdapter, "typing">> {
  return createAdapter(options);
}

export function createAdapter(options: AdapterOptions & { onAttempt?: (key: string, info: SendDiagnostic) => void }): ChannelAdapter & Required<Pick<ChannelAdapter, "typing">> {
  const { dataDir, logger, onAttempt } = options;
  const config = readConfig(dataDir, options.config);
  const now = options.now ?? Date.now;
  const dir = weixinDir(dataDir);
  let outbound: Outbound | undefined;
  let stopRun: (() => Promise<void>) | undefined;
  let stopping: Promise<void> | undefined;
  let hasStopped = false;

  return {
    id: "weixin",
    capabilities: {
      markdown: true, buttons: false, edit: false, typing: true, threads: false,
      inbound: ["text", "image", "voice", "file"], outbound: ["text", "image", "file"],
      maxTextLength: config.maxTextLength, proactive: { mode: "window" },
    },
    async start(sink) {
      if (stopping) await stopping;
      if (stopRun) return;
      let status: Parameters<ChannelSink["state"]>[0]["status"] | undefined;
      let previousDetail: string | undefined;
      const report = (next: NonNullable<typeof status>, detail?: string) => {
        if (status === next && previousDetail === detail) return;
        status = next;
        previousDetail = detail;
        try { sink.state({ status: next, ...(detail ? { detail } : {}) }); }
        catch { logger?.warn?.("无法通知网关微信通道状态。"); }
      };
      const lifecycle = new AbortController();
      const runWithLock = async (unlock: () => void) => {
        let state: State;
        try {
          state = new State(dataDir);
          try {
            state.pruneOutbox(now(), config.choiceTtlMs);
          } catch (error) {
            state.close();
            throw error;
          }
        } catch {
          unlock();
          report("failed", "无法打开微信通道数据库，请检查数据目录权限。");
          return;
        }

        const pruning = pruneMedia(join(dir, "media"), config.mediaRetentionDays, now()).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") logger?.warn?.("部分微信旧附件未能清理。");
        });
        let changed = new AbortController();
        let watched: WeixinAccount | undefined;
        const readAccount = () => {
          let account: WeixinAccount | undefined;
          try { account = readActiveAccount(dataDir, config); }
          catch { logger?.debug?.("暂时无法读取微信账号文件。"); }
          if (JSON.stringify(watched) !== JSON.stringify(account)) {
            watched = account;
            changed.abort();
            changed = new AbortController();
          }
        };

        const runAccount = async (account: WeixinAccount, signal: AbortSignal) => {
          const id = account.ilinkBotId;
          let stale = false;
          let waitStale = false;
          let poll = new AbortController();
          const session = createOutbound({
            account, state, config, now, signal, logger, onAttempt, isStale: () => stale,
            onAuth: () => {
              if (signal.aborted) return;
              if (!waitStale) {
                waitStale = true;
                poll.abort();
              }
              stale = true;
              report("needs-login", staleDetail);
            },
          });
          outbound = session;
          const notify = async (action: "start" | "stop", signal: AbortSignal, timeout?: number) => {
            try {
              checkBot(await botRequest(account, config, "msg/notify" + action, {}, signal, timeout));
            } catch {
              if (!signal.aborted) logger?.warn?.(action === "start" ? "微信启动通知未成功。" : "微信停止通知未成功。");
            }
          };
          let started = false;
          try {
            await pruning;
            signal.throwIfAborted();
            started = true;
            await notify("start", signal);
            let timeout = config.longPollTimeoutMs;
            let failures = 0;
            let emptyPolls = 0;
            while (!signal.aborted) {
              if (waitStale) {
                await pause(config.staleRetryMs, signal);
                waitStale = false;
                poll = new AbortController();
              }
              const batchSignal = AbortSignal.any([signal, poll.signal]);
              while (!signal.aborted) {
                const row = state.pending(id);
                if (!row) break;
                const message = JSON.parse(row.raw);
                if (message.message_type !== 2 && !(Number(message.delete_time_ms) > 0)) {
                  const conversation = conversationOf(message);
                  if (conversation) state.observe(id, row, conversation, message.context_token);
                  const translated = await translate(message, row.key, {
                    account: id, state, dir, config, now: now(), receivedAt: row.received_at, signal,
                  });
                  let attempts = 0;
                  while (true) {
                    signal.throwIfAborted();
                    try {
                      await abortable("action" in translated ? sink.action(translated.action) : sink.message(translated.message), signal);
                      break;
                    } catch {
                      signal.throwIfAborted();
                      logger?.warn?.("网关暂时未接收微信消息，稍后重试当前消息。");
                      await pause(backoff(config.reconnectBaseMs, config.reconnectMaxMs, attempts++), signal);
                    }
                  }
                  state.finish(id, row.ordinal, "action" in translated ? translated.action.key : undefined);
                } else {
                  state.finish(id, row.ordinal);
                }
              }
              if (batchSignal.aborted) continue;
              try {
                const startedAt = performance.now();
                const response = await botRequest(account, config, "getupdates", { get_updates_buf: state.cursor(id) },
                  batchSignal, timeout + 10_000);
                const elapsed = performance.now() - startedAt;
                batchSignal.throwIfAborted();
                checkBot(response);
                if (response.msgs !== undefined && !Array.isArray(response.msgs)) throw new Error();
                const messages = response.msgs ?? [];
                if (Number.isFinite(response.longpolling_timeout_ms)) {
                  timeout = Math.max(1_000, Math.min(120_000, (response.longpolling_timeout_ms ?? invariantFailure("Expected response.longpolling_timeout_ms"))));
                }
                state.storeBatch(id, messages.map((message) => ({ key: messageKey(message), message })),
                  typeof response.get_updates_buf === "string" ? response.get_updates_buf : undefined, now());
                failures = 0;
                stale = false;
                report("connected");
                if (!messages.length && elapsed < 1_000) {
                  await pause(Math.min(5_000, config.reconnectBaseMs * 2 ** Math.min(emptyPolls++, 30)), batchSignal);
                } else {
                  emptyPolls = 0;
                  if (messages.length && !state.pending(id)) await pause(20, batchSignal);
                }
              } catch (error) {
                if (batchSignal.aborted) continue;
                if (isAuth(error)) {
                  stale = true;
                  waitStale = true;
                  report("needs-login", staleDetail);
                } else {
                  report("reconnecting", "微信连接暂时中断，正在重试。");
                  await pause(backoff(config.reconnectBaseMs, config.reconnectMaxMs, failures++), signal);
                }
              }
            }
          } finally {
            outbound = undefined;
            await session.drain();
            if (started) await notify("stop", AbortSignal.timeout(2_000), 2_000);
          }
        };

        readAccount();
        const timer = setInterval(readAccount, Math.max(1, config.accountPollMs));
        try {
          while (!lifecycle.signal.aborted) {
            const signal = AbortSignal.any([lifecycle.signal, changed.signal]);
            const account = watched;
            try {
              if (account) {
                await runAccount(account, signal);
              } else {
                report("needs-login", loginDetail);
                await pause(config.accountPollMs, signal);
              }
            } catch {
              if (!signal.aborted) {
                if (status !== "needs-login") report("reconnecting", "微信通道暂时无法处理消息，正在重试。");
                await pause(config.reconnectBaseMs, signal).catch(() => {});
              }
            }
          }
        } finally {
          clearInterval(timer);
          await pruning;
          try { state.close(); } finally { unlock(); }
        }
      };

      const run = Promise.resolve().then(async () => {
        try {
          while (!lifecycle.signal.aborted) {
            let unlock: () => void;
            try {
              unlock = acquireLock(dataDir);
            } catch (error) {
              report("failed", lockDetail);
              // SQLite 扩展错误码的低 8 位区分 BUSY、LOCKED 和其他数据库错误。
              const code = ((error as { errcode?: number }).errcode ?? 0) & 255;
              if (code !== 5 && code !== 6) return;
              await pause(Math.max(1, config.accountPollMs * 5), lifecycle.signal).catch(() => {});
              continue;
            }
            await runWithLock(unlock);
            return;
          }
        } finally {
          stopRun = undefined;
        }
      });
      hasStopped = false;
      stopRun = async () => {
        hasStopped = true;
        lifecycle.abort();
        await run;
      };
    },
    stop() {
      if (stopping) return stopping;
      hasStopped = true;
      if (!stopRun) return Promise.resolve();
      stopping = stopRun().finally(() => { stopping = undefined; });
      return stopping;
    },
    send(message) {
      if (message.partial === true) {
        return Promise.resolve({ ok: false, reason: "unsupported", detail: "微信不能修改已发消息，请发送完整内容。" });
      }
      return hasStopped ? Promise.resolve(stopped) : outbound?.send(message) ?? Promise.resolve(needsLogin);
    },
    typing(conversation) {
      return outbound?.typing(conversation) ?? Promise.resolve();
    },
  };
}

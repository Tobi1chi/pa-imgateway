import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface WeComAdapterOptions {
  botId: string;
  secret: string;
  dataDir: string;
  wsUrl?: string;
  welcome?: string;
  botName?: string;
  buttons?: "card" | "text";
  typingText?: string;
  timings?: Partial<typeof defaultTimings>;
  limits?: Partial<typeof defaultLimits>;
  maxDownloadBytes?: number;
  log?: (level: "info" | "warn" | "error", msg: string) => void;
}

const defaultTimings = {
  heartbeatMs: 30_000,
  reconnectBaseMs: 1_000,
  ackTimeoutMs: 5_000,
  partialIntervalMs: 1_000,
  streamDeadlineMs: 570_000,
  cardAutoUpdateMs: 2_000,
  authRetryMs: 300_000,
  sinkRetryBaseMs: 1_000,
  sinkRetryMaxMs: 60_000,
  rateWaitMaxMs: 5_000,
  downloadTimeoutMs: 60_000,
};

const defaultLimits = { perMinute: 30, perHour: 1_000, uploadsPerMinute: 30, uploadsPerHour: 1_000 };

export function resolveOptions(options: WeComAdapterOptions) {
  const log = options.log;
  return {
    ...options,
    dataDir: resolve(options.dataDir),
    welcome: options.welcome ?? "你好，我在。有什么我能帮你？",
    typingText: options.typingText ?? "正在处理…",
    buttons: options.buttons ?? "card",
    maxDownloadBytes: options.maxDownloadBytes ?? 100 * 1024 * 1024,
    timings: { ...defaultTimings, ...options.timings },
    limits: { ...defaultLimits, ...options.limits },
    log: (level: "info" | "warn" | "error", message: string) =>
      log?.(level, options.secret ? message.replaceAll(options.secret, "[已隐藏]") : message),
  };
}

export type Options = ReturnType<typeof resolveOptions>;

export function defaultDataDir() {
  return join(process.env.PA_DATA_DIR || process.env.DSH_HOME || join(homedir(), ".dsh"), "pa-imgateway", "wecom");
}

export const credentialsHelp = "请到企业微信管理后台的智能机器人设置，确认已开启长连接，并核对 Bot ID 和 Secret。";

export function loadConfig(dataDir: string): { ok: true; config: WeComAdapterOptions } | { ok: false; detail: string } {
  const path = join(dataDir, "config.json");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { ok: false, detail: `${missing ? "找不到配置文件" : "无法读取配置文件"} ${path}。${credentialsHelp}` };
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, detail: `${path} 的 JSON 格式有误。请修正后填写 botId 和 secret。${credentialsHelp}` };
  }

  const config = value && typeof value === "object" ? value as Partial<WeComAdapterOptions> : {};
  const missing = (["botId", "secret"] as const).filter(key => typeof config[key] !== "string" || !config[key]?.trim());
  if (missing.length) {
    return { ok: false, detail: `请在 ${path} 填写 ${missing.join("、")}。${credentialsHelp}` };
  }
  if (statSync(path).mode & 0o177) console.warn(`企业微信配置文件权限比 0600 宽，请收紧 ${path} 的权限。`);

  const { botId, secret, wsUrl, welcome, botName, buttons, typingText, timings, limits, maxDownloadBytes } =
    config as WeComAdapterOptions;
  return { ok: true, config: { botId: botId.trim(), secret: secret.trim(), dataDir, wsUrl, welcome, botName, buttons,
    typingText, timings, limits, maxDownloadBytes } };
}

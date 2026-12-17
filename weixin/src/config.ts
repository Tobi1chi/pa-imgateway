import { fail as invariantFailure } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import pkg from "../package.json" with { type: "json" };

export const defaults = {
  apiBaseUrl: "https://ilinkai.weixin.qq.com",
  cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
  acctBaseUrl: "https://weixin110.qq.com",
  trustedHosts: ["qq.com"],
  protocolVersion: "3.0.0",
  botAgent: `PA-Weixin/${pkg.version} DSH/0.2.2-rc.5`,
  appId: "bot",
  longPollTimeoutMs: 35_000,
  requestTimeoutMs: 15_000,
  reconnectBaseMs: 1_000,
  reconnectMaxMs: 60_000,
  staleRetryMs: 3_600_000,
  accountPollMs: 2_000,
  windowCooldownMs: 600_000,
  rateLimitBaseMs: 60_000,
  rateLimitMaxMs: 1_800_000,
  receiptless: "unknown" as "unknown" | "ok",
  maxTextLength: 2_000,
  partIntervalMs: 500,
  choiceTtlMs: 86_400_000,
  typingTtlMs: 15_000,
  maxMediaBytes: 104_857_600,
  mediaIdleTimeoutMs: 30_000,
  mediaRetentionDays: 30,
};

export type WeixinConfig = typeof defaults;
export interface Logger {
  debug?(text: string): void;
  info?(text: string): void;
  warn?(text: string): void;
  error?(text: string): void;
}

export interface WeixinAccount {
  version: 1;
  botToken: string;
  ilinkBotId: string;
  baseUrl: string;
  ilinkUserId: string;
  savedAt: string;
}

export function weixinDir(dataDir: string): string {
  return join(dataDir, "pa-imgateway", "weixin");
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("无法读取微信通道的 JSON 文件，请检查文件格式和权限。");
  }
}

export function readConfig(dataDir: string, config?: Partial<WeixinConfig>): WeixinConfig {
  const merged = { ...defaults, ...readJson(join(weixinDir(dataDir), "config.json")) as Partial<WeixinConfig>, ...config };
  merged.maxTextLength = Math.max(1, Math.floor(merged.maxTextLength) || defaults.maxTextLength);
  return merged;
}

export function loadAccount(dataDir: string): WeixinAccount | undefined {
  const account = readJson(join(weixinDir(dataDir), "account.json")) as Partial<WeixinAccount> | undefined;
  if (account?.version === 1 && typeof account.botToken === "string" && account.botToken.trim() &&
      typeof account.ilinkBotId === "string" && account.ilinkBotId.trim() &&
      typeof account.baseUrl === "string" && typeof account.ilinkUserId === "string" && typeof account.savedAt === "string") {
    return account as WeixinAccount;
  }
}

export function saveAccount(dataDir: string, account: WeixinAccount): void {
  const dir = ensureDir(weixinDir(dataDir));
  const temporary = join(dir, `account-${randomUUID()}.tmp`);
  writeFileSync(temporary, JSON.stringify(account) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temporary, join(dir, "account.json"));
}

export function channelVersion(config: WeixinConfig): string {
  return `${config.protocolVersion}/pa-weixin-${pkg.version}`;
}

export function botAgent(raw: string): string {
  const products: string[] = [];
  for (const token of raw.match(/\([^)]*\)|[^\s]+/g) ?? []) {
    if (/openclaw/i.test(token)) continue;
    if (/^[\w.-]{1,32}\/[\w.+-]{1,32}$/.test(token)) products.push(token);
    else if (products.length && !(products.at(-1) ?? invariantFailure("Expected products.at")).endsWith(")") &&
      /^\([\x20-\x27\x2a-\x7e]{1,64}\)$/.test(token)) products[products.length - 1] += " " + token;
    else continue;
    if (products.join(" ").length > 256) {
      products.pop();
      break;
    }
  }
  return products.join(" ") || "PA-Weixin";
}

export function trustedUrl(value: unknown, config: WeixinConfig): string | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && new URL(config.apiBaseUrl).protocol === "http:")) return;
    if (config.trustedHosts.some((allowed) => {
      const host = allowed.toLowerCase();
      return url.hostname === host || url.hostname.endsWith("." + host);
    })) return url.href;
  } catch {
    return;
  }
}

export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return setTimeout(ms, undefined, { signal });
}

export function backoff(base: number, max: number, failures: number): number {
  return Math.min(max, Math.max(1, base * (2 ** Math.min(30, failures)) * (0.8 + Math.random() * 0.4)));
}

export async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

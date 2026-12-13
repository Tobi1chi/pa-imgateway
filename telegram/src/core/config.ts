import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isIP } from "node:net";
import type { TelegramConfig } from "./types.ts";

export const defaults = {
  apiRoot: "https://api.telegram.org",
  richMessages: "auto",
  pollTimeoutSeconds: 30,
  requestTimeoutMs: 30_000,
  retryBaseMs: 1_000,
  retryMaxMs: 30_000,
  maxRateLimitWaitSeconds: 30,
  editIntervalMs: 1_000,
  mediaGroupDelayMs: 800,
} satisfies Partial<TelegramConfig>;

const numericOptions = [
  "pollTimeoutSeconds", "requestTimeoutMs", "retryBaseMs", "retryMaxMs",
  "maxRateLimitWaitSeconds", "editIntervalMs", "mediaGroupDelayMs",
] as const;

export function settings(config: TelegramConfig) {
  return {
    ...defaults,
    ...Object.fromEntries(numericOptions.map(key => [key, config[key] ?? defaults[key]])),
    apiRoot: config.apiRoot ?? defaults.apiRoot,
    richMessages: config.richMessages ?? defaults.richMessages,
  } as { [K in keyof typeof defaults]: NonNullable<TelegramConfig[K]> };
}

export function stateDirectory(dataDir?: string): string {
  const root = dataDir ?? process.env.PA_DATA_DIR ?? join(process.env.DSH_HOME || join(homedir(), ".dsh"), "pa");
  return join(root, "pa-imgateway", "telegram");
}

function configPath(stateDir: string): string {
  return join(stateDir, "config.json");
}

export function loginDetail(stateDir: string): string {
  return `Telegram Bot token 无效或已撤销。请在 @BotFather 获取新 token，写入 ${configPath(stateDir)}，然后重启通道。`;
}

export function validToken(token: string): boolean {
  return /^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token);
}

export function apiUrl(raw: string): URL {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("apiRoot 应为不带账号、查询参数或片段的 HTTP(S) 地址。");
  }
  return url;
}

export function proxyUrl(raw: string): URL {
  const hasProtocol = /^\S+:\/\//.test(raw);
  if (!hasProtocol && !/:\d+\/?$/.test(raw)) throw new Error("代理地址缺少端口");
  const address = hasProtocol ? raw : `http://${raw}`;
  const url = new URL(address.replace(/^socks5:\/\//i, "socks5h://"));
  if (!["http:", "https:", "socks5h:"].includes(url.protocol) || !url.hostname
    || !["", "/"].includes(url.pathname) || url.search || url.hash) {
    throw new Error("不支持的代理地址");
  }
  decodeURIComponent(url.username);
  decodeURIComponent(url.password);
  return url;
}

export const proxyHelp = "代理地址格式不对。可填写主机:端口、带协议的 HTTP(S) 或 SOCKS5 地址，或用 direct 强制直连。";

function noProxy(target: URL, rules: string): boolean {
  const hostname = target.hostname.toLowerCase().replace(/\.$/, "");
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  return rules.toLowerCase().split(/[\s,]+/).some(rule => {
    if (!rule) return false;
    if (rule === "*") return true;
    const entry = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(rule);
    if (!entry || (entry[2] && entry[2] !== port)) return false;
    const host = entry[1].replace(/\.$/, "");
    const suffix = host.replace(/^\*?\./, "");
    return hostname === suffix || (!isIP(suffix) && hostname.endsWith(`.${suffix}`));
  });
}

export function resolveProxy(config: TelegramConfig, env: Record<string, string | undefined>, target: URL) {
  const hostname = target.hostname.toLowerCase().replace(/\.$/, "");
  const loopback = hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]"
    || /^127\./.test(hostname) && isIP(hostname) === 4 || /^\[::ffff:7f[\da-f]{2}:/.test(hostname);
  const candidates = ["TELEGRAM_PROXY", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
  const configured = config.proxy?.trim();
  const source = configured ? "config.json" :
    loopback || noProxy(target, env.NO_PROXY || env.no_proxy || "") ? undefined :
      candidates.find(key => env[key]?.trim());
  const raw = source === "config.json" ? configured : source && env[source]?.trim();
  if (raw === "direct" || source === undefined) {
    return { url: undefined, description: source ? `直连（${source}）` : "直连" };
  }
  try {
    const url = proxyUrl(raw ?? "");
    return { url, description: `${url.protocol}//${url.host}（${source}）` };
  } catch {
    throw new Error(`${source} 中的${proxyHelp}`);
  }
}

export function loadConfig(stateDir: string):
  | { ok: true; config: TelegramConfig; warnings: string[] }
  | { ok: false; detail: string } {
  const path = configPath(stateDir);
  const fail = (reason: string) => ({
    ok: false as const,
    detail: `${reason} 请在 ${path} 填写配置，例如 {"token":"123456:替换成BotFather发的token","proxy":"socks5h://127.0.0.1:1080"}。`,
  });

  let raw: string;
  let mode: number;
  try {
    raw = readFileSync(path, "utf8");
    mode = statSync(path).mode & 0o777;
  } catch (error) {
    return fail((error as NodeJS.ErrnoException).code === "ENOENT" ? "还没有 Telegram 配置文件。" : "读不到 Telegram 配置文件，请检查文件权限。");
  }

  let value: Partial<TelegramConfig>;
  try {
    value = JSON.parse(raw);
  } catch {
    return fail("Telegram 配置的 JSON 格式有误。");
  }
  if (!value || typeof value !== "object" || typeof value.token !== "string" || !value.token.trim()) {
    return fail("Telegram 配置缺少 token。");
  }
  if (value.apiRoot !== undefined) {
    try {
      apiUrl(typeof value.apiRoot === "string" ? value.apiRoot : "");
    } catch {
      return fail("apiRoot 应为不带账号、查询参数或片段的 HTTP(S) 地址。");
    }
  }
  if (value.proxy !== undefined) {
    if (typeof value.proxy !== "string") return fail(proxyHelp);
    const proxy = value.proxy.trim();
    try {
      if (proxy && proxy !== "direct") proxyUrl(proxy);
    } catch {
      return fail(proxyHelp);
    }
  }
  if (value.richMessages !== undefined && !["auto", "always", "off"].includes(value.richMessages)) {
    return fail("richMessages 只能填 auto、always 或 off。");
  }
  for (const key of numericOptions) {
    const field = value[key];
    const minimum = ["requestTimeoutMs", "retryBaseMs", "retryMaxMs"].includes(key) ? 1 : 0;
    const maximum = key === "pollTimeoutSeconds" ? 500 : key === "maxRateLimitWaitSeconds" ? 2_147_483 : 500_000_000;
    if (field !== undefined && (!Number.isSafeInteger(field) || field < minimum || field > maximum)) {
      return fail(`${key} 应填写有效的非负整数（最小 ${minimum}，最大 ${maximum}）。`);
    }
  }
  return {
    ok: true,
    config: { ...value, token: value.token.trim() },
    warnings: mode === 0o600 ? [] : [`${path} 的权限不是 0600，建议用 chmod 600 只给自己读写权限。`],
  };
}

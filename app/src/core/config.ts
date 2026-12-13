import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AppConfig, Settings } from "./types.ts";

export const CHANNEL = "app";
/** InboundMessage.account for every device. Bindings read `app / local / <device id>`. */
export const ACCOUNT = "local";

export const defaults: Omit<Settings, "publicUrl" | "avatarPath"> = {
  agentName: "猫猫",
  maxUploadBytes: 50 * 1024 * 1024,
  ackTimeoutMs: 10_000,
  helloTimeoutMs: 10_000,
  pingAfterMs: 25_000,
  deadAfterMs: 60_000,
  pairTtlMs: 5 * 60_000,
  fileRetentionDays: 30,
};

const numeric = ["maxUploadBytes", "ackTimeoutMs", "helloTimeoutMs", "pingAfterMs", "deadAfterMs", "pairTtlMs", "fileRetentionDays"] as const;

export function dataRoot(dataDir?: string): string {
  return dataDir ?? process.env.PA_DATA_DIR ?? join(process.env.DSH_HOME || join(homedir(), ".dsh"), "pa");
}

export function stateDirectory(dataDir?: string): string {
  return join(dataRoot(dataDir), "pa-imgateway", CHANNEL);
}

/** The gateway keeps its SQLite next to the channel directories. */
export function gatewayDirectory(stateDir: string): string {
  return join(dirname(stateDir), "gateway");
}

/** pa-ui stores avatars under the PA data root. */
export function defaultAvatar(stateDir: string): string {
  return join(dirname(dirname(stateDir)), "avatars", "idle");
}

export function configPath(stateDir: string): string {
  return join(stateDir, "config.json");
}

export function settings(config: AppConfig = {}): Settings {
  const merged: Settings = { ...defaults, agentName: config.agentName?.trim() || defaults.agentName };
  for (const key of numeric) merged[key] = config[key] ?? defaults[key];
  if (config.publicUrl) merged.publicUrl = config.publicUrl.replace(/\/+$/, "");
  if (config.avatarPath) merged.avatarPath = config.avatarPath;
  return merged;
}

export function validBaseUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && ["", "/"].includes(url.pathname);
  } catch {
    return false;
  }
}

/** config.json is optional: the channel holds no platform credentials. */
export function loadConfig(stateDir: string): { ok: true; config: AppConfig } | { ok: false; detail: string } {
  const path = configPath(stateDir);
  const fail = (reason: string) => ({
    ok: false as const,
    detail: `${reason} 请检查 ${path}，例如 {"publicUrl":"https://pa-host.example.ts.net","agentName":"猫猫"}。`,
  });
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, config: {} };
    return fail("读不到手机通道配置文件，请检查文件权限。");
  }
  let value: AppConfig;
  try {
    value = JSON.parse(raw);
  } catch {
    return fail("手机通道配置的 JSON 格式有误。");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("手机通道配置应是一个 JSON 对象。");
  if (value.publicUrl !== undefined && (typeof value.publicUrl !== "string" || !validBaseUrl(value.publicUrl))) {
    return fail("publicUrl 应是不带路径、查询参数和账号的 https 基址。");
  }
  if (value.agentName !== undefined && (typeof value.agentName !== "string" || value.agentName.length > 40)) {
    return fail("agentName 应是 40 字以内的文字。");
  }
  if (value.avatarPath !== undefined && (typeof value.avatarPath !== "string" || !value.avatarPath)) {
    return fail("avatarPath 应是图片文件路径。");
  }
  for (const key of numeric) {
    const field = value[key];
    if (field !== undefined && (!Number.isSafeInteger(field) || field < 1)) return fail(`${key} 应填写正整数。`);
  }
  return { ok: true, config: value };
}

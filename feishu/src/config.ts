import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FeishuConfig } from "./types.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function loadFeishuConfig(dataDir: string):
  { ok: true; config: FeishuConfig } | { ok: false; detail: string } {
  const file = join(dataDir, "config.json");
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
    if ((statSync(file).mode & 0o777) !== 0o600) {
      process.emitWarning("飞书 config.json 存有 App Secret，建议将权限设为 0600（chmod 600）。");
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: false, detail: "还没有飞书 config.json。请在通道的数据目录创建文件并填入 appId 和 appSecret。" }
      : { ok: false, detail: "无法读取飞书 config.json，请检查文件权限。" };
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, detail: "飞书 config.json 的 JSON 格式有误，请检查引号和逗号。" };
  }
  if (!isRecord(value)) return { ok: false, detail: "飞书 config.json 应为一个 JSON 对象。" };
  const missing = ["appId", "appSecret"].filter(key => typeof value[key] !== "string" || !value[key].trim());
  if (missing.length) {
    return { ok: false, detail: `飞书 config.json 缺少 ${missing.join("、")}，请在开发者后台「凭证与基础信息」查看。` };
  }

  const choices = {
    render: ["auto", "card", "text"],
    threads: ["quote", "thread"],
    urgent: ["off", "app"],
  };
  for (const [field, options] of Object.entries(choices)) {
    if (value[field] !== undefined && !options.includes(value[field] as string)) {
      return { ok: false, detail: `飞书 config.json 的 ${field} 可填 ${options.join("、")}。` };
    }
  }
  if (value.domain !== undefined && !validDomain(value.domain)) {
    return { ok: false, detail: "飞书 config.json 的 domain 可填 feishu、lark 或完整的 HTTP(S) 地址。" };
  }
  if (value.account !== undefined && (typeof value.account !== "string" || !value.account.trim())) {
    return { ok: false, detail: "飞书 config.json 的 account 应为非空字符串。" };
  }
  if (value.typingEmoji !== undefined && value.typingEmoji !== false &&
      (typeof value.typingEmoji !== "string" || !value.typingEmoji)) {
    return { ok: false, detail: "飞书 config.json 的 typingEmoji 应为表情名称或 false。" };
  }
  if (value.card !== undefined && (!isRecord(value.card) || !["detail", "compact"].includes(value.card.style as string))) {
    return { ok: false, detail: "飞书 config.json 的 card.style 可填 detail 或 compact。" };
  }
  if (value.maxDownloadBytes !== undefined && !positive(value.maxDownloadBytes)) {
    return { ok: false, detail: "飞书 config.json 的 maxDownloadBytes 应为正数。" };
  }
  if (value.rateLimits !== undefined && (!isRecord(value.rateLimits) ||
      ["conversationQps", "appQps"].some(key =>
        isRecord(value.rateLimits) && value.rateLimits[key] !== undefined && !positive(value.rateLimits[key])))) {
    return { ok: false, detail: "飞书 config.json 的 rateLimits 应为对象，QPS 应为正数。" };
  }
  return { ok: true, config: value as unknown as FeishuConfig };
}

function positive(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validDomain(value: unknown): boolean {
  if (value === "feishu" || value === "lark") return true;
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return !!url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}

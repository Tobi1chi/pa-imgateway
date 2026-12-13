import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderOutbound } from "../src/render.ts";
import type { FeishuConfig, OutboundMessage } from "../src/types.ts";

const config = { appId: "cli_example", appSecret: "example" };
const base = { conversation: "oc_example" };
const approvalTitle = "给老王发邮件，可以吗？";
const emailSummary = "**收件人**　老王（wang@example.com）\n\n**主题**　周五交付确认\n\n**正文摘要**　告知老王周五下午发交付包，请他回复确认。";
const approval: Omit<OutboundMessage, "key"> = {
  ...base,
  text: [approvalTitle, emailSummary, "30 分钟内没回的话，我就先不做。"].join("\n\n"),
  buttons: [{ id: "allow", label: "同意", style: "primary" }, { id: "reject", label: "不同意", style: "danger" }],
  presentation: { kind: "approval", title: approvalTitle, tone: "warning" },
};

function decision(title: string, tone: "success" | "danger" | "neutral", status: string): Omit<OutboundMessage, "key"> {
  return {
    ...base,
    text: [title, status, emailSummary].join("\n\n"),
    presentation: { kind: "approval", title, tone },
  };
}

export const cards: Record<string, [Omit<OutboundMessage, "key">, FeishuConfig]> = {
  "approval-detail": [approval, { ...config, card: { style: "detail" } }],
  "approval-compact": [approval, { ...config, card: { style: "compact" } }],
  "approval-decided": [decision("✅ 已同意 · 14:02", "success", "这次会继续发送邮件。"), config],
  "approval-rejected": [decision("已拒绝 · 14:02", "danger", "这封邮件暂不发送。"), config],
  "approval-expired": [decision("已过期 · 14:30", "neutral", "30 分钟内未收到答复，这封邮件暂不发送。"), config],
  reply: [{ ...base, text: "我先核对交付清单，马上把差异整理给你。", partial: true, presentation: { kind: "reply" } }, config],
  notice: [{ ...base, text: "交付复盘还有 10 分钟\n\n会议 14:30 开始。可以先打开本周交付清单。",
    presentation: { kind: "notice", title: "交付复盘还有 10 分钟", tone: "info" },
    buttons: [{ id: "ack", label: "知道了", style: "primary" }, { id: "snooze", label: "稍后提醒" }],
  }, config],
  "topic-reply": [{ ...base, text: "已更新 **周五交付清单**，新增两份验收记录。", replyTo: "om_example",
    topic: "周五交付", inThread: false, presentation: { kind: "reply" } }, config],
};

export function renderExample(name: string, [message, options]: typeof cards[string]): string {
  const [rendered] = renderOutbound({ key: name, ...message }, options);
  if (rendered?.msg_type !== "interactive") throw new Error(`Example ${name} did not render a card`);
  return JSON.stringify(JSON.parse(rendered.content), null, 2) + "\n";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directory = new URL("../examples/cards/", import.meta.url);
  mkdirSync(directory, { recursive: true });
  for (const [name, example] of Object.entries(cards)) {
    writeFileSync(new URL(name + ".json", directory), renderExample(name, example));
  }
}

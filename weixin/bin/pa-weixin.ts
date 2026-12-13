#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import qrcode from "qrcode-terminal";
import { createAdapter, readActiveAccount } from "../src/adapter.ts";
import { ensureDir, pause, readConfig, weixinDir } from "../src/config.ts";
import { loadAccount, loginWeixin, type Attachment, type InboundMessage, type OutboundMessage, type SendResult } from "../src/index.ts";
import { createOutbound, type SendDiagnostic } from "../src/outbound.ts";
import { acquireLock, State } from "../src/state.ts";

class CliError extends Error {}

async function withPrompt<T>(fn: (ask: (prompt: string, hidden?: boolean) => Promise<string>, signal: AbortSignal) => Promise<T>) {
  let hidden = false;
  const output = new Writable({
    write(chunk, _, done) {
      if (!hidden) process.stdout.write(chunk);
      done();
    },
  });
  const terminal = !!process.stdin.isTTY && !!process.stdout.isTTY;
  const rl = createInterface({ input: process.stdin, output, terminal });
  const abort = new AbortController();
  rl.on("SIGINT", () => abort.abort());
  const ask = async (prompt: string, secret = false) => {
    hidden = secret;
    if (secret) process.stdout.write(prompt);
    try {
      return (await rl.question(secret ? "" : prompt, { signal: abort.signal })).trim();
    } finally {
      if (secret) process.stdout.write("\n");
      hidden = false;
    }
  };
  try {
    return await fn(ask, abort.signal);
  } finally {
    rl.close();
    output.end();
  }
}

async function login(dataDir: string, verifyPin: boolean): Promise<void> {
  const result = await withPrompt((ask, signal) => loginWeixin({
    dataDir, verifyPin, signal, ui: {
      async askOwner() {
        for (;;) {
          const answer = (await ask("是给你自己绑定吗？[Y/n] ")).toLowerCase();
          if (!answer || answer === "y") return "self";
          if (answer === "n") return "other";
        }
      },
      async showQr(content, kind) {
        console.log(kind === "realname" ? "请用已经开通微信支付实名的微信扫描：" : "请用微信扫描绑定二维码：");
        await new Promise<void>((done) => qrcode.generate(content, { small: true }, (rendered) => {
          process.stdout.write(rendered);
          done();
        }));
        console.log("二维码内容（可复制）\n" + content);
      },
      async askPin(attempt) {
        while (true) {
          const pin = await ask(attempt > 1 ? "上次的 PIN 不正确，请再输入一次：" : "请输入手机上显示的数字 PIN：", true);
          if (/^\d+$/.test(pin)) return pin;
          console.log("请输入数字。");
        }
      },
      say: console.log,
    },
  }));
  if (result.status === "confirmed") console.log("微信已登录。去微信里给它发一句话。");
  else {
    console.log(result.message);
    if (result.status === "failed") process.exitCode = 1;
  }
}

function status(dataDir: string) {
  const account = loadAccount(dataDir);
  if (!account) {
    console.log("微信尚未登录。请运行 pa-weixin login。");
    return;
  }
  console.log(`微信已登录，账号尾号 ${account.ilinkBotId.slice(-4)}。`);
  const state = new State(dataDir);
  try {
    const conversations = state.conversations(account.ilinkBotId);
    if (!conversations.length) console.log("尚未收到会话消息。");
    else console.table(conversations.map(({ conversation, received_at, cooldown, cooldown_until }) => ({
      会话: conversation,
      上次收到消息: new Date(received_at).toISOString(),
      冷却: cooldown && cooldown_until > Date.now()
        ? `${cooldown === "rate-limited" ? "频率受限" : "窗口关闭"}，至 ${new Date(cooldown_until).toISOString()}`
        : "无",
    })));
  } finally {
    state.close();
  }
}

async function logout(dataDir: string): Promise<void> {
  if (!loadAccount(dataDir)) {
    console.log("本机没有已登录的微信账号。");
    return;
  }
  const yes = await withPrompt(async (ask) => /^(?:y|yes)$/i.test(await ask("删除本机的微信登录记录？[y/N] ")));
  if (!yes) {
    console.log("已取消。");
    return;
  }
  unlinkSync(join(weixinDir(dataDir), "account.json"));
  console.log("已退出本机登录。如需解除绑定，请在微信里打开「微信 ClawBot」，进入聊天详情，选择解除连接。");
}

function showResult(result: SendResult): void {
  if (result.ok) console.log(`已发送 ${result.messageIds.length} 条。`);
  else {
    console.log(result.detail);
    process.exitCode = 1;
  }
}

async function push(dataDir: string, text: string): Promise<void> {
  const config = readConfig(dataDir);
  const account = readActiveAccount(dataDir, config);
  if (!account) throw new CliError("微信尚未登录，请先运行 pa-weixin login。");
  let unlock: () => void;
  try { unlock = acquireLock(dataDir); }
  catch { throw new CliError("微信通道正在使用数据目录，请先停止正在运行的通道再执行 push。"); }
  try {
    const state = new State(dataDir);
    const abort = new AbortController();
    const onInterrupt = () => abort.abort();
    process.once("SIGINT", onInterrupt);
    try {
      const target = state.conversations(account.ilinkBotId)
        .find((entry) => entry.context_token && !entry.conversation.startsWith("group:"));
      if (!target) throw new CliError("没有可用的私聊会话，请先在微信里给机器人发一条消息。");
      const sender = createOutbound({ account, config, state, signal: abort.signal, now: Date.now,
        isStale: () => false, onAuth: () => {} });
      try {
        showResult(await sender.send({ key: randomUUID(), conversation: target.conversation, text }));
      } finally {
        abort.abort();
        await sender.drain();
      }
    } finally {
      process.removeListener("SIGINT", onInterrupt);
      state.close();
    }
  } finally {
    unlock();
  }
}

function parseDelays(value?: string): number[] {
  if (!value) return [];
  const units = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const delays = value.split(",").map((entry) => {
    const match = /^(\d+)(ms|s|m|h|d)$/.exec(entry.trim());
    const delay = match ? Number(match[1]) * units[match[2] as keyof typeof units] : 0;
    if (!Number.isSafeInteger(delay) || delay <= 0) throw new CliError("推送间隔格式如 --push-after 10m,2h,26h。");
    return delay;
  });
  return [...new Set(delays)].sort((a, b) => a - b);
}

interface LogEvent extends Omit<SendDiagnostic, "message_id_suffix"> {
  time: string;
  action: string;
  interval_ms: number | null;
  planned_interval_ms?: number;
  result: string;
}

function formatInterval(ms: number | null | undefined): string {
  if (ms == null) return "—";
  const parts: string[] = [];
  for (const [unit, name] of [[86_400_000, "天"], [3_600_000, "小时"], [60_000, "分钟"], [1_000, "秒"], [1, "毫秒"]] as const) {
    const count = Math.floor(ms / unit);
    if (count) parts.push(`${count} ${name}`);
    ms %= unit;
    if (parts.length === 2) break;
  }
  return parts.join(" ") || "0 毫秒";
}

function report(path: string): void {
  let contents: string;
  try { contents = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    console.log("还没有试用记录。");
    return;
  }
  const rows = contents.split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEvent);
  const isReceived = ({ action }: LogEvent) => action === "收到消息" || action === "收到选项回复";
  const isPush = ({ action }: LogEvent) => action.startsWith("定时推送 ");
  const received = rows.filter(isReceived);
  const pushed = rows.filter(isPush);
  const sent = rows.filter((row) => !isReceived(row) && !isPush(row));
  const summary = ({ result, ret, errmsg, has_message_id }: LogEvent) => ({
    结果: result, ret, errmsg, 有无编号: has_message_id ? "有" : "无",
  });
  console.log("收到消息");
  console.table(received.map((row) => ({ 时间: row.time, 动作: row.action })));
  console.log("发送记录");
  console.table(sent.map((row) => ({ 时间: row.time, 动作: row.action, ...summary(row) })));
  console.log("定时推送");
  console.table(pushed.map((row) => ({ 时间: row.time, 动作: row.action,
    计划间隔: formatInterval(row.planned_interval_ms), 实际间隔: formatInterval(row.interval_ms), ...summary(row),
  })));
}

const buttons = [{ id: "agree", label: "同意" }, { id: "decline", label: "拒绝" }];

function demoPng(): Buffer {
  const size = 320;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const row = size * 3 + 1;
  const pixels = Buffer.alloc(size * row);
  const colors = [0x157a66, 0xf4b54a, 0x325ea9, 0xd65860];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x % 160;
      const dy = y % 160;
      const gutter = dx < 5 || dx >= 155 || dy < 5 || dy >= 155;
      const color = gutter ? 0xffffff : colors[2 * Math.floor(y / 160) + Math.floor(x / 160)];
      pixels.writeUIntBE(color, y * row + x * 3 + 1, 3);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  };
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

function demoLongText(limit: number): string {
  const sections = [
    "# 微信通道试用\n\n第 1 段。检查 **粗体** 和行内代码 `pa-weixin trial`。\n\n",
    "第 2 段。检查代码块完整显示。\n\n```js\nconst channel = 'weixin';\nconsole.log(channel);\n```\n\n",
    "第 3 段。检查表格与链接。\n\n| 功能 | 用法 |\n| --- | --- |\n| 收消息 | 扫码后发一句话 |\n| 试用 | 查看发送记录 |\n\n[示例链接](https://example.com/)\n\n",
  ];
  let size = sections.join("").length;
  while (size <= limit * 2.1) {
    const paragraph = `第 ${sections.length + 1} 段。这里是微信通道的长文拆分测试。请按段落序号检查消息有没有漏发、重复或乱序。\n\n`;
    sections.push(paragraph);
    size += paragraph.length;
  }
  return sections.join("");
}

function demoAttachment(dir: string, image: boolean): Attachment {
  const path = join(ensureDir(join(dir, "trial-demo")), image ? "试用.png" : "试用.txt");
  writeFileSync(path, image ? demoPng() : "这是一份微信通道试用附件。\n", { mode: 0o600 });
  return { kind: image ? "image" : "file", mime: image ? "image/png" : "text/plain", path };
}

async function trial(dataDir: string, noEcho: boolean, delays: number[]): Promise<void> {
  const dir = ensureDir(weixinDir(dataDir));
  const path = join(dir, "trial-log.jsonl");
  const state = new State(dataDir);
  const config = readConfig(dataDir);
  const diagnostics = new Map<string, SendDiagnostic[]>();
  const abort = new AbortController();
  let connected = false;
  const empty: SendDiagnostic = { ret: null, errmsg: "", has_message_id: false };
  const adapter = createAdapter({ dataDir, onAttempt(key, info) {
    diagnostics.get(key)?.push(info);
  } });
  const log = (action: string, result: string, interval_ms: number | null, diagnostic: SendDiagnostic = empty, planned_interval_ms?: number) => {
    const { ret, errmsg, has_message_id } = diagnostic;
    const event: LogEvent = { time: new Date().toISOString(), action, result, interval_ms, planned_interval_ms, ret, errmsg, has_message_id };
    appendFileSync(path, JSON.stringify(event) + "\n", { mode: 0o600 });
  };
  const runSend = async (message: OutboundMessage, action: string, interval: number | null, planned?: number) => {
    if (abort.signal.aborted) return;
    const attempts: SendDiagnostic[] = [];
    diagnostics.set(message.key, attempts);
    try {
      const result = await adapter.send(message);
      const records = attempts.length ? attempts : [empty];
      for (const [index, info] of records.entries()) {
        const failed = !result.ok && index === records.length - 1;
        const outcome = failed ? result.reason : "ok";
        log(action, outcome, interval, info, planned);
        const receipt = info.has_message_id ? `有微信消息编号（后 6 位 ${info.message_id_suffix}）` : "无微信消息编号";
        const hint = info.has_message_id ? "" : "。看看手机上收到没有。";
        const detail = failed && !info.errmsg ? `。 ${result.detail}` : "";
        console.log(`${action} · 结果 ${outcome} · ${receipt} · ret=${info.ret ?? "—"} · errmsg=${info.errmsg || "—"}${detail}${hint}`);
      }
    } finally {
      diagnostics.delete(message.key);
    }
  };
  const onMessage = async (message: InboundMessage) => {
    const text = message.text || message.attachments.filter(({ kind }) => kind === "voice")
      .map(({ transcript }) => transcript).filter(Boolean).join("\n");
    console.log(`[${message.at}] ${message.sender.id} ${text}`);
    for (const { kind, path, name } of message.attachments) {
      console.log(`附件 ${kind} · 文件名 ${name ?? basename(path)} · 保存路径 ${path}`);
    }
    log("收到消息", "ok", null);
    if (noEcho || message.isGroup || abort.signal.aborted) return;
    const send: OutboundMessage = { key: "trial:echo:" + message.id, conversation: message.conversation, text: "" };
    let action = "自动回复";
    switch (message.text.trim()) {
      case "/图": case "/文件":
        action = message.text.trim() === "/图" ? "发送图片" : "发送文件";
        send.attachments = [demoAttachment(dir, action === "发送图片")];
        break;
      case "/长文":
        action = "发送长文";
        send.text = demoLongText(config.maxTextLength);
        break;
      case "/按钮":
        action = "发送选项";
        send.text = "请选择一项。";
        send.buttons = buttons;
        break;
      case "/输入中":
        action = "显示输入状态";
        await adapter.typing?.(message.conversation);
        await pause(2_000, abort.signal).catch(() => {});
        send.text = "输入状态演示结束。";
        break;
      default:
        send.text = text ? `收到：${text}` : "收到你的消息。";
        if (message.attachments.length) send.text += "\n附件：" + message.attachments.map((item) => item.kind).join("、");
    }
    await runSend(send, action, null);
  };

  let timer: NodeJS.Timeout | undefined;
  let scheduled: Promise<void> | undefined;
  async function pushDue(): Promise<void> {
    if (!connected || abort.signal.aborted) return;
    const account = readActiveAccount(dataDir, config);
    if (!account) return;
    const latest = state.conversations(account.ilinkBotId).find((row) => row.context_token && !row.conversation.startsWith("group:"));
    if (!latest) return;
    const done = state.pushed(account.ilinkBotId, latest);
    for (const [index, delay] of delays.entries()) {
      if (abort.signal.aborted || !connected) return;
      const current = state.conversations(account.ilinkBotId).find((row) => row.context_token && !row.conversation.startsWith("group:"));
      if (current?.conversation !== latest.conversation || current.inbound_id !== latest.inbound_id) return;
      const interval = Date.now() - latest.received_at;
      if (done.includes(delay) || interval < delay || !state.claimPush(account.ilinkBotId, latest, delay)) continue;
      await runSend({
        key: `trial:push:${latest.conversation}:${latest.inbound_id}:${delay}`,
        conversation: latest.conversation, text: `试用推送 #${index + 1}：距你上次发消息 ${formatInterval(delay)}`,
      }, `定时推送 ${index + 1}`, interval, delay);
    }
  }

  const interrupt = () => abort.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    await adapter.start({
      state({ status, detail }) {
        connected = status === "connected";
        console.log(detail ?? "微信已连接。");
        if (status === "failed") {
          process.exitCode = 1;
          abort.abort();
        }
      },
      message: onMessage,
      async action(action) {
        console.log(`收到选项回复：${action.buttonId}`);
        log("收到选项回复", "ok", null);
        if (!noEcho) await runSend({ key: "trial:choice:" + action.id, conversation: action.conversation,
          text: action.buttonId === "agree" ? "你选了同意。" : "你选了拒绝。" }, "确认选项", null);
      },
    });
    if (delays.length) {
      timer = setInterval(() => {
        if (scheduled) return;
        scheduled = pushDue().catch(() => { console.error("暂时无法执行微信试用推送。"); }).finally(() => { scheduled = undefined; });
      }, Math.max(10, Math.min(1_000, delays[0])));
    }
    if (!abort.signal.aborted) await new Promise<void>((done) => abort.signal.addEventListener("abort", () => done(), { once: true }));
  } finally {
    clearInterval(timer);
    abort.abort();
    await adapter.stop();
    await scheduled;
    state.close();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    report(path);
  }
}

async function main(): Promise<void> {
  const { positionals: [command, ...args], values } = parseArgs({
    allowPositionals: true,
    options: {
      "data-dir": { type: "string" },
      "pin": { type: "boolean" },
      "push-after": { type: "string" },
      "no-echo": { type: "boolean" },
      "report": { type: "boolean" },
    },
  });
  const selectedDir = values["data-dir"] || process.env.PA_DATA_DIR;
  if (!selectedDir) throw new CliError("请用 --data-dir 指定数据目录，或设置 PA_DATA_DIR。");
  const dataDir = resolve(selectedDir);
  switch (command) {
    case "login": await login(dataDir, !!values.pin); return;
    case "status": status(dataDir); return;
    case "logout": await logout(dataDir); return;
    case "trial":
      if (values.report) report(join(weixinDir(dataDir), "trial-log.jsonl"));
      else await trial(dataDir, !!values["no-echo"], parseDelays(values["push-after"]));
      return;
    case "push": {
      const text = args.join(" ").trim();
      if (!text) throw new CliError("用法：pa-weixin push <文字>");
      await push(dataDir, text);
      return;
    }
    default: throw new CliError("用法：pa-weixin <login|status|logout|trial|push>");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof CliError ? error.message : "微信命令未完成，请检查参数、数据目录和文件权限。");
  process.exitCode = 1;
});

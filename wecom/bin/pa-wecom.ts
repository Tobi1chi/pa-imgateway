#!/usr/bin/env node
import { fail as invariantFailure } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { defaultDataDir } from "../src/config.ts";
import { createWeComAdapter, loadConfig, type Attachment, type ChannelSink,
  type InboundMessage, type OutboundMessage, type SendResult, type WeComAdapterOptions } from "../src/index.ts";

function init(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, "config.json");
  try {
    writeFileSync(path, JSON.stringify({ botId: "", secret: "" }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log(`已创建 ${path}。`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    console.log(`${path} 已经存在，保留原有配置。`);
  }
  console.log("在企业微信管理后台创建智能机器人并开启长连接，填好 Bot ID 和 Secret，再运行 pa-wecom check。");
}

async function check(options: WeComAdapterOptions) {
  const adapter = createWeComAdapter(options);
  let exit = 5;
  let message = "企业微信网络不通，或订阅请求迟迟没有回执。";
  let settle: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>(resolve => {
      timeout = setTimeout(resolve, (options.timings?.ackTimeoutMs ?? 5_000) + 1_000);
      void adapter.start({ async message() {}, async action() {}, state(state) {
        if (state.status === "connected") {
          exit = 0;
          message = "已连上企业微信，机器人订阅成功。";
          settle = setTimeout(resolve, 500);
        } else {
          clearTimeout(settle);
          if (state.status === "needs-login") exit = state.detail?.includes("846601") ? 3 : 2;
          if (state.status === "failed") exit = 4;
          if (state.status === "reconnecting") exit = 5;
          message = exit === 5 ? "企业微信网络不通，或订阅未成功。" : state.detail ?? message;
          resolve();
        }
      } }).catch(() => {
        message = "企业微信通道启动失败，请检查数据目录权限。";
        resolve();
      });
    });
    console[exit ? "error" : "log"](message);
    return exit;
  } finally {
    clearTimeout(settle);
    clearTimeout(timeout);
    await adapter.stop();
  }
}

function sample(dir: string, image: boolean): Attachment {
  const path = join(dir, image ? "试用图片.png" : "试用文件.txt");
  const data = image
    ? Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR6sAAAAASUVORK5CYII=", "base64")
    : Buffer.from("你好，这是一份从企业微信通道发出的试用文件。\n");
  writeFileSync(path, data, { mode: 0o600 });
  return { path, kind: image ? "image" : "file", mime: image ? "image/png" : "text/plain" };
}

function showFailure(result: SendResult) {
  if (!result.ok) console.error(`发送结果：${result.detail}`);
  return result;
}

async function demoMessage(adapter: ReturnType<typeof createWeComAdapter>, m: InboundMessage, signal: AbortSignal, dir: string) {
  const conversation = m.conversation;
  const reply = (text: string, extra?: Partial<OutboundMessage>) =>
    adapter.send({ conversation, replyTo: m.id, key: randomUUID(), text, ...extra }).then(showFailure);
  const text = m.text.trim();
  switch (text) {
    case "按钮":
      await reply("要继续试用吗？", { buttons: [
        { id: "yes", label: "继续", style: "primary" }, { id: "no", label: "先到这里", style: "danger" },
      ] });
      break;
    case "流式": {
      const key = randomUUID();
      const parts = ["我来试着把", "我来试着把这句话", "我来试着把这句话一点点写出来。"];
      const first = await adapter.send({ conversation, replyTo: m.id, key, text: "我来试着", partial: true });
      if (!first.ok) {
        if (first.reason === "unsupported") await reply((parts.at(-1) ?? invariantFailure("Expected parts.at")), { key });
        else showFailure(first);
        break;
      }
      const id = first.messageIds[0];
      for (const [index, part] of parts.entries()) {
        await delay(1_100, undefined, { signal });
        showFailure(await adapter.edit(conversation, id, { conversation, key: randomUUID(), text: part,
          partial: index < parts.length - 1 }));
      }
      break;
    }
    case "长文": await reply("这里有一段长文，会自动分成几条。\n\n" +
      Array.from({ length: 260 }, (_, i) => `第 ${i + 1} 段。消息很长的时候，我会尽量在一段话结束的地方换条发送。\n\n`).join(""));
      break;
    case "图片":
    case "文件": await reply("", { attachments: [sample(dir, text === "图片")] }); break;
    case "推送":
      await reply("我会在 20 秒后主动给你发一条消息。");
      void delay(20_000, undefined, { signal }).then(async () => {
        showFailure(await adapter.send({ conversation, key: randomUUID(), text: "20 秒到了，这是一条主动推送。" }));
      }).catch(() => {});
      break;
    case "慢":
      await adapter.typing(conversation);
      await delay(3_500, undefined, { signal });
      await reply("让你久等了，已经处理好。");
      break;
    default:
      await reply(text ? `你刚才说：${m.text}` : "", { attachments: m.attachments });
  }
}

async function tryIt(options: WeComAdapterOptions) {
  const adapter = createWeComAdapter({ ...options, welcome: "", log: (level, message) => console[level](message) });
  const controller = new AbortController();
  let owner: string | undefined;
  let exit = 0;
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    console.log("等连上后，给机器人发一句话。我只回应第一个发消息的人。");
    console.log("可以试试「按钮」「流式」「长文」「图片」「文件」「推送」或「慢」。按 Ctrl-C 退出。");
    const done = new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
    const sink: ChannelSink = {
      state(state) {
        if (state.status === "failed" || state.status === "needs-login") {
          exit = state.status === "failed" ? 4 : state.detail?.includes("846601") ? 3 : 2;
          stop();
        }
      },
      async message(m) {
        owner ??= m.sender.id;
        if (m.sender.id !== owner) return;
        console.log(`[${m.conversation}] ${m.text}`, m.attachments.map(attachment => attachment.name ?? "附件"));
        try {
          await demoMessage(adapter, m, controller.signal, options.dataDir);
        } catch {
          if (!controller.signal.aborted) console.error("刚才的演示未能完成，可以再试一次。");
        }
      },
      async action(a) {
        if (a.senderId !== owner) return;
        console.log(`[${a.conversation}] 你点了 ${a.buttonId}`);
        const text = a.buttonId === "yes" ? "收到，我们继续。" : "好，那就先到这里。";
        await adapter.edit(a.conversation, a.messageId, { conversation: a.conversation, key: randomUUID(), text });
        showFailure(await adapter.send({ conversation: a.conversation, key: randomUUID(), text }));
      },
    };
    await adapter.start(sink);
    await done;
    return exit;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await adapter.stop();
  }
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true,
    options: { "data-dir": { type: "string" }, help: { type: "boolean", short: "h" } } });
  const verb = positionals[0];
  if (values.help || !verb) {
    console.log("用法：pa-wecom init | check | try [--data-dir 路径]");
    return 0;
  }
  if (!["init", "check", "try"].includes(verb) || positionals.length !== 1) throw new Error("请使用 init、check 或 try。");
  const dir = values["data-dir"] ? resolve(values["data-dir"]) : defaultDataDir();
  if (verb === "init") {
    init(dir);
    return 0;
  }
  const loaded = loadConfig(dir);
  if (!loaded.ok) {
    console.error(loaded.detail);
    return 1;
  }
  return verb === "check" ? check(loaded.config) : tryIt(loaded.config);
}

main().then(exit => { process.exitCode = exit; }).catch(error => {
  console.error(error instanceof Error ? error.message : "企业微信命令未能完成。");
  process.exitCode = 1;
});

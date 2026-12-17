import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { Context } from "@deepseek-ai/cordis";
import { encode } from "silk-wasm";
import { ensureDir, weixinDir } from "../src/config.ts";
import { loadAccount, type ChannelAdapter, type PaImGateway } from "../src/index.ts";
import * as plugin from "../src/plugin.ts";
import { acquireLock } from "../src/state.ts";
import { createSink, fakeBackend, fixtureDir, sampleMessage, until } from "./fake-backend.ts";

test("Cordis 网关出现时注册，服务撤走和插件卸载时注销并停止", async (t) => {
  const dataDir = fixtureDir(t);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const adapters: ChannelAdapter[] = [];
  let disposed = 0;
  const channelFiber = ctx.plugin(plugin, { dataDir });
  await wait(20);
  assert.equal(adapters.length, 0);

  const paired = createSink();
  const service: PaImGateway = {
    register(adapter) {
      adapters.push(adapter);
      void adapter.start(paired.sink);
      return () => { disposed++; };
    },
  };
  const provide = (child: Context) => { child.provide("paImGateway", service); };
  const first = ctx.plugin(provide);
  await until(() => adapters.length === 1 && paired.states[0]?.status === "needs-login");
  await first.dispose();
  assert.equal(disposed, 1);
  const afterStop = await adapters[0].send({ key: "k", conversation: "alice", text: "测试" });
  assert.ok(!afterStop.ok && afterStop.reason === "network");
  ctx.plugin(provide);
  await until(() => adapters.length === 2);
  await channelFiber.dispose();
  assert.equal(disposed, 2);
});

const bin = new URL("../bin/pa-weixin.ts", import.meta.url).pathname;
const execute = promisify(execFile);

test("CLI status、push、trial 自动回复和跨重启推送、report、logout", { timeout: 12_000 }, async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  const dir = ensureDir(weixinDir(dataDir));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ ...backend.config, receiptless: "ok" }), { mode: 0o600 });
  backend.login(dataDir, "fixture-account-1234");
  const updates = [sampleMessage("1", "命令行消息")];
  backend.on("getupdates", () => ({ ret: 0, msgs: updates.splice(0), get_updates_buf: "trial-cursor" }));
  backend.on("sendmessage", () => ({ ret: 0 }));
  const args = (...command: string[]) => [bin, "--data-dir", dataDir, ...command];
  const cli = (...command: string[]) => execute(process.execPath, args(...command));
  let child: ChildProcessWithoutNullStreams | undefined;
  t.after(() => { child?.kill("SIGTERM"); });

  async function launch(noEcho = false) {
    child = spawn(process.execPath, args("trial", "--push-after", "80ms,2s", ...(noEcho ? ["--no-echo"] : [])));
    child.stdout.resume();
    child.stderr.resume();
    await once(child, "spawn");
    return child;
  }
  async function finish(current: ChildProcessWithoutNullStreams) {
    const done = once(current, "exit");
    current.kill("SIGINT");
    assert.deepEqual(await done, [0, null]);
  }

  const first = await launch();
  await until(() => backend.seen("sendmessage").length === 2);
  assert.match(backend.seen("sendmessage")[0].body.msg.item_list[0].text_item.text, /命令行消息/);
  assert.equal(backend.seen("sendmessage")[1].body.msg.item_list[0].text_item.text, "试用推送 #1：距你上次发消息 80 毫秒");
  await finish(first);
  const second = await launch(true);
  await until(() => backend.seen("sendmessage").length === 3, 4_000);
  assert.equal(backend.seen("sendmessage")[2].body.msg.item_list[0].text_item.text, "试用推送 #2：距你上次发消息 2 秒");
  await finish(second);
  const result = await cli("status");
  assert.match(result.stdout, /1234/);
  assert.match(result.stdout, /alice/);
  assert.ok(!result.stdout.includes("fixture-account-credential"));
  const report = (await cli("trial", "--report")).stdout;
  assert.match(report, /收到消息\n[\s\S]*发送记录\n[\s\S]*定时推送\n/);
  assert.match(report, /计划间隔.*实际间隔.*结果.*ret.*errmsg.*有无编号/);
  assert.match(report, /定时推送 2.*2 秒/);
  const log = readFileSync(join(dir, "trial-log.jsonl"), "utf8");
  assert.ok(!/命令行消息|fixture-account-credential|fixture-context/.test(log));
  assert.match(log, /"has_message_id":false/);
  assert.match(log, /"planned_interval_ms":2000/);
  assert.match((await cli("push", "主动发送")).stdout, /已发送 1 条/);
  const logout = spawn(process.execPath, args("logout"));
  const exited = once(logout, "exit");
  let prompt = "";
  logout.stdout.on("data", (data) => { prompt += data.toString(); });
  logout.stderr.resume();
  await until(() => prompt.includes("删除本机"));
  logout.stdin.end("y\n");
  assert.deepEqual(await exited, [0, null]);
  assert.equal(loadAccount(dataDir), undefined);
});

test("进程异常退出后可直接接管轮询锁", { timeout: 6_000 }, async (t) => {
  const dataDir = fixtureDir(t);
  const stateModule = new URL("../src/state.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireLock } from ${JSON.stringify(stateModule)};
    // Keep the SQLite handle reachable until SIGKILL. Exit handlers cannot run on SIGKILL.
    process.once("exit", acquireLock(process.argv[1]));
    console.log("锁已取得");
    setInterval(() => {}, 1000);
  `, dataDir], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  child.stderr.resume();
  const [held] = await once(child.stdout, "data");
  assert.match(held.toString(), /锁已取得/);
  const { createWeixinAdapter } = await import("../src/index.ts");
  const adapter = createWeixinAdapter({ dataDir, config: { accountPollMs: 10 } });
  t.after(() => adapter.stop());
  const events = createSink();
  await adapter.start(events.sink);
  assert.equal(events.states[0]?.status, "failed");
  child.kill("SIGKILL");
  await exited;
  await until(() => events.states.at(-1)?.status === "needs-login");
});

test("trial 遇到轮询锁立即退出", { timeout: 4_000 }, async (t) => {
  const dataDir = fixtureDir(t);
  const unlock = acquireLock(dataDir);
  try {
    await assert.rejects(execute(process.execPath, [bin, "--data-dir", dataDir, "trial"], { timeout: 2_000 }),
      (error: Error & { code?: number; stdout?: string }) => error.code === 1 && /锁/.test(error.stdout ?? ""));
  } finally {
    unlock();
  }
});

test("trial 演示文字和语音转写回显、按钮、长文、图片及脱敏回执", { timeout: 8_000 }, async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  const dir = ensureDir(weixinDir(dataDir));
  const limit = 480;
  writeFileSync(join(dir, "config.json"), JSON.stringify({ ...backend.config, receiptless: "ok", maxTextLength: limit }), { mode: 0o600 });
  backend.login(dataDir);
  const key = Buffer.alloc(16, 5);
  const cipher = createCipheriv("aes-128-ecb", key, null);
  const silk = Buffer.from((await encode(Buffer.alloc(4_800), 24_000)).data);
  const voice = Buffer.concat([cipher.update(silk), cipher.final()]);
  const updates = [
    sampleMessage("1", "回显这句", { item_list: [
      { type: 1, text_item: { text: "回显这句" } },
      { type: 2, image_item: { file_name: "收到的图.png", media: { full_url: backend.base + "/cdn/inbound" } } },
    ] }),
    sampleMessage("2", "", { item_list: [{ type: 3, voice_item: {
      text: "语音回显这句", media: { full_url: backend.base + "/cdn/voice", aes_key: key.toString("base64") },
    } }] }),
    sampleMessage("3", "/按钮"), sampleMessage("4", "/长文"), sampleMessage("5", "/图"),
  ];
  backend.on("getupdates", () => ({ msgs: updates.splice(0) }));
  backend.on("cdn/inbound", (_, res) => { res.end(Buffer.from("89504e470d0a1a0a", "hex")); });
  backend.on("cdn/voice", (_, res) => { res.end(voice); });
  backend.on("getuploadurl", () => ({ upload_full_url: backend.base + "/cdn/upload" }));
  backend.on("cdn/upload", (_, res) => { res.writeHead(200, { "x-encrypted-param": "fixture-download" }).end(); });
  backend.on("sendmessage", (call) => backend.seen("sendmessage").length === 1
    ? { ret: 0, errmsg: `回执提示 ${call.body.msg.context_token}` }
    : { ret: 0, message_id: "123456789012345" });
  const current = spawn(process.execPath, [bin, "--data-dir", dataDir, "trial"]);
  t.after(() => { current.kill("SIGTERM"); });
  let output = "";
  current.stdout.on("data", (data) => { output += data.toString(); });
  current.stderr.resume();
  const exited = once(current, "exit");
  await until(() => output.includes("发送图片 · 结果"));
  current.kill("SIGINT");
  assert.deepEqual(await exited, [0, null]);
  const items = backend.seen("sendmessage").map(({ body }) => body.msg.item_list[0]);
  assert.equal(items[0].text_item.text, "收到：回显这句\n附件：image");
  assert.equal(items[1].text_item.text, "收到：语音回显这句\n附件：voice");
  assert.match(items[2].text_item.text, /回复数字选择/);
  const long = items.slice(3, -1).map((item) => item.text_item.text as string).join("");
  assert.ok([...long].length > 2 * limit);
  assert.match(long, /第 1 段.*\*\*粗体\*\*.*`pa-weixin trial`/);
  assert.match(long, /```js\nconst channel/);
  assert.match(long, /\| 功能 \| 用法 \|/);
  assert.match(long, /示例链接（https:\/\/example.com\/）/);
  const numbers = [...long.matchAll(/第 (\d+) 段/g)].map((match) => Number(match[1]));
  assert.ok(numbers.length > 3 && numbers.every((n, i) => n === i + 1));
  assert.equal(items.at(-1)?.type, 2);
  const png = readFileSync(join(dir, "trial-demo", "试用.png"));
  assert.equal(png.readUInt32BE(16), 320);
  assert.equal(png.readUInt32BE(20), 320);
  const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  assert.equal(pixels.length, 320 * (320 * 3 + 1));
  assert.notDeepEqual(pixels.subarray(9_642, 9_645), pixels.subarray(10_122, 10_125));
  assert.match(output, /附件 image · 文件名 收到的图\.png · 保存路径 .*收到的图\.png/);
  assert.match(output, /\] alice 语音回显这句\n附件 voice/);
  assert.match(output, /自动回复 · 结果 ok · 无微信消息编号 · ret=0 · errmsg=回执提示 \*\*\*。看看手机上收到没有/);
  assert.match(output, /发送图片 · 结果 ok · 有微信消息编号（后 6 位 012345） · ret=0/);
  assert.ok(!output.includes("fixture-context") && !output.includes("123456789012345"));
  const log = readFileSync(join(dir, "trial-log.jsonl"), "utf8");
  assert.match(log, /回执提示 \*\*\*/);
  assert.ok(!log.includes("fixture-context") && !log.includes("message_id_suffix"));
});

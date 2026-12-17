import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { Context } from "@deepseek-ai/cordis";
import { apiUrl, resolveProxy, stateDirectory } from "../src/core/config.ts";
import { loadConfig, type ChannelAdapter, type PaImGateway } from "../src/core/index.ts";
import { apply, Config, inject, name } from "../src/dsh/plugin.ts";
import { eventually, fakeConnect, fakeSocks, fakeToken, fixture, outgoing, reject, sink, update } from "./fake.ts";

test("状态目录优先取显式配置，再取 PA_DATA_DIR，默认使用 DSH 主目录下的 pa", t => {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  process.env = { ...previous, PA_DATA_DIR: "/example/pa-data", DSH_HOME: "/example/dsh" };
  const state = (root: string) => join(root, "pa-imgateway", "telegram");

  assert.equal(stateDirectory("/example/explicit"), state("/example/explicit"));
  assert.equal(stateDirectory(), state("/example/pa-data"));
  delete process.env.PA_DATA_DIR;
  assert.equal(stateDirectory(), state(join("/example/dsh", "pa")));
  process.env.DSH_HOME = "";
  assert.equal(stateDirectory(), state(join(homedir(), ".dsh", "pa")));
  delete process.env.DSH_HOME;
  assert.equal(stateDirectory(), state(join(homedir(), ".dsh", "pa")));
});

test("代理优先级、NO_PROXY、大小写环境变量、回环豁免及显式直连", () => {
  const target = apiUrl("https://api.telegram.test:443");
  const loopback = apiUrl("http://127.9.0.1:1234");
  const ctx = { token: fakeToken() };
  const env = {
    TELEGRAM_PROXY: "socks5://localhost:1010",
    HTTPS_PROXY: "http://localhost:2020",
    https_proxy: "http://localhost:3030",
    ALL_PROXY: "http://localhost:4040",
    all_proxy: "http://localhost:5050",
  };
  assert.equal(resolveProxy(ctx, env, target).url?.href, "socks5h://localhost:1010");
  assert.equal(resolveProxy(ctx, { ...env, TELEGRAM_PROXY: undefined }, target).url?.port, "2020");
  assert.equal(resolveProxy(ctx, { https_proxy: env.https_proxy, ALL_PROXY: env.ALL_PROXY }, target).url?.port, "3030");
  assert.equal(resolveProxy(ctx, { all_proxy: env.all_proxy }, target).url?.port, "5050");
  assert.equal(resolveProxy(ctx, { ...env, NO_PROXY: ".telegram.test:443,example.test" }, target).url, undefined);
  assert.equal(resolveProxy(ctx, { ...env, no_proxy: "*" }, target).url, undefined);
  assert.equal(resolveProxy(ctx, env, loopback).url, undefined);
  assert.equal(resolveProxy(ctx, env, apiUrl("http://[::1]")).url, undefined);
  assert.equal(resolveProxy({ ...ctx, proxy: "direct" }, env, target).url, undefined);
  const explicit = resolveProxy({ ...ctx, proxy: "http://tester:synthetic-pass@localhost:6060" },
    { ...env, NO_PROXY: "*" }, loopback);
  assert.equal(explicit.url?.port, "6060");
  assert.equal(explicit.description, "http://localhost:6060（config.json）");
  assert.throws(() => resolveProxy(ctx, { TELEGRAM_PROXY: "unsupported://credentials@local" }, target),
    /TELEGRAM_PROXY.*代理地址格式不对/);
});

test("HTTP CONNECT 务必用于 API、文件下载和 multipart 上传，失败后新建连接", async t => {
  const { api, adapter, directory } = await fixture(t);
  const proxy = await fakeConnect(t, api.port);
  const channel = adapter({ proxy: `http://tester:fake-pass@127.0.0.1:${proxy.port}` }, { NO_PROXY: "*" });
  proxy.controls.refuse = 2;
  assert((await channel.send(outgoing("proxy-retry", "测试 HTTP 代理"))).ok);
  assert.equal(proxy.records.length, 3);
  assert.equal(api.log("sendMessage").length, 1);

  const file = join(directory, "proxy-file.txt");
  await writeFile(file, "上传经代理");
  assert((await channel.send(outgoing("proxy-upload", "代理上传", {
    attachments: [{ kind: "file", mime: "text/plain", path: file }],
  }))).ok);
  api.files.set("proxied", "下载经代理");
  api.add(update(1, { text: undefined, document: { file_id: "proxied", file_unique_id: "p", file_name: "下载.txt" } }));
  const input = sink();
  await channel.start(input.consumer);
  const incoming = await eventually(() => input.messages[0]);
  assert.equal(await readFile(incoming.attachments[0].path, "utf8"), "下载经代理");
  assert.equal(api.log("sendDocument").length, 1);
  assert.equal(api.log("download").length, 1);
  assert.equal(proxy.records.length, 5);
  assert.equal(api.log("getMe")[0].socketId, api.log("download")[0].socketId);
  assert(proxy.records.every(record => record.target === `127.0.0.1:${api.port}` && record.authenticated));
});

test("SOCKS5 交给代理解析域名，支持认证和失败重试", async t => {
  const { api, adapter } = await fixture(t);
  const proxy = await fakeSocks(t, api.port);
  proxy.controls.refusals = 1;
  const channel = adapter({
    apiRoot: `http://fake-bot.invalid:${api.port}`, proxy: undefined,
  }, { TELEGRAM_PROXY: `socks5://fake-user:fake-pass@127.0.0.1:${proxy.port}` });
  assert((await channel.send(outgoing("socks", "通过 SOCKS 发送"))).ok);
  assert.deepEqual(proxy.records, Array(2).fill({ target: "fake-bot.invalid", port: api.port, domain: true }));
  assert.equal(proxy.controls.authenticated, 2);
  assert.equal(api.log("sendMessage").length, 1);
});

test("stop 关闭静默的 HTTP CONNECT 和 SOCKS 握手", async t => {
  const { api, adapter } = await fixture(t);
  const connect = await fakeConnect(t, api.port);
  const socks = await fakeSocks(t, api.port);
  connect.controls.hang = true;
  socks.controls.hang = true;
  const httpChannel = adapter({ proxy: `http://127.0.0.1:${connect.port}`, requestTimeoutMs: 20_000 });
  const socksChannel = adapter({ proxy: `socks5h://127.0.0.1:${socks.port}`, requestTimeoutMs: 20_000 });
  await Promise.all([httpChannel.start(sink().consumer), socksChannel.start(sink().consumer)]);
  await eventually(() => connect.records.length === 1 && socks.controls.connections === 1);
  await Promise.all([httpChannel.stop(), socksChannel.stop()]);
  await eventually(() => connect.controls.closed === 1 && socks.controls.closed === 1);
  assert.equal(api.calls.length, 0);
});

test("可确定未发送的代理错误自重试，账本下次只补发原来的后半段", async t => {
  const { api, adapter } = await fixture(t);
  const proxy = await fakeConnect(t, api.port);
  const channel = adapter({ proxy: `http://127.0.0.1:${proxy.port}`, richMessages: "off" });
  api.hooks.set("sendMessage", (call, res) => {
    if (api.log("sendMessage").length === 1) proxy.controls.refuse = 3;
    return api.respond(call, res);
  });
  const message = outgoing("pending-network", "b".repeat(5_000));
  const bad = await channel.send(message);
  assert(!bad.ok && bad.reason === "network");
  assert.equal(proxy.records.length, 4);
  assert.equal(api.log("sendMessage").length, 1);
  assert.deepEqual(await channel.send(message), { ok: true, messageIds: ["101", "102"] });
  assert.deepEqual(api.log("sendMessage").map(call => call.body.text.length), [4096, 904]);
});

test("配置缺文件、缺字段、坏 JSON 或代理地址时指明文件；权限过宽只警告", async t => {
  const { stateDir } = await fixture(t);
  const path = join(stateDir, "config.json");
  for (const [value, expected] of [
    [undefined, /还没有.*config\.json/],
    ["{", /JSON 格式有误/],
    ["{}", /缺少 token/],
    [JSON.stringify({ token: fakeToken(), proxy: "ftp://hidden:fake-pass@host" }), /代理地址格式不对/],
    [JSON.stringify({ token: fakeToken(), editIntervalMs: -1 }), /editIntervalMs/],
  ] as const) {
    if (value !== undefined) {
      await mkdir(stateDir, { recursive: true });
      await writeFile(path, value);
    }
    const config = loadConfig(stateDir);
    assert(!config.ok);
    assert.match(config.detail, expected);
    assert(config.detail.includes(path) && config.detail.includes('{"token"'));
    assert(!config.detail.includes("fake-pass"));
  }
  const token = fakeToken();
  await writeFile(path, JSON.stringify({ token, proxy: "direct" }));
  await chmod(path, 0o644);
  const loaded = loadConfig(stateDir);
  assert(loaded.ok);
  assert.equal(loaded.config.token, token);
  assert.match(loaded.warnings[0], /0600/);
  await chmod(path, 0o600);
  const secured = loadConfig(stateDir);
  assert(secured.ok && !secured.warnings.length);
});

test("空代理配置交给环境变量，配置与环境里的主机:端口都走 HTTP CONNECT", async t => {
  const { api, adapter, stateDir, config } = await fixture(t);
  const proxy = await fakeConnect(t, api.port);
  const address = `127.0.0.1:${proxy.port}`;
  const root = apiUrl(`http://fake-bot.invalid:${api.port}`);
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, "config.json");
  const env = { TELEGRAM_PROXY: address };
  for (const proxyValue of ["", "  ", address]) {
    await writeFile(path, JSON.stringify({ ...config, proxy: proxyValue }), { mode: 0o600 });
    const loaded = loadConfig(stateDir);
    assert(loaded.ok);
    const resolved = resolveProxy(loaded.config, env, root);
    assert.equal(resolved.url?.href, `http://${address}/`);
    assert(resolved.description.endsWith(proxyValue.trim() ? "（config.json）" : "（TELEGRAM_PROXY）"));
  }
  const channel = adapter({ apiRoot: root.href, proxy: "" }, env);
  assert((await channel.send(outgoing("short-proxy", "走代理"))).ok);
  assert.equal(proxy.records[0].target, `fake-bot.invalid:${api.port}`);
});

test("环境代理格式坏了，通道上报 failed 并说明怎样修", async t => {
  const { api, adapter } = await fixture(t);
  const channel = adapter({ apiRoot: `http://fake-bot.invalid:${api.port}`, proxy: undefined }, {
    TELEGRAM_PROXY: "bad://fake-password@invalid",
  });
  const input = sink();
  await channel.start(input.consumer);
  assert.equal(input.states[0].status, "failed");
  assert.match((input.states[0].detail ?? assert.fail("Expected input.states")), /TELEGRAM_PROXY.*代理地址格式不对/);
  assert(!(input.states[0].detail ?? assert.fail("Expected input.states")).includes("fake-password"));
  assert.equal(api.calls.length, 0);
});

test("打不开 SQLite 时指出状态目录，并停止发起轮询", async t => {
  const { api, adapter, directory } = await fixture(t);
  const path = join(directory, "named-like-state-dir");
  await writeFile(path, "文件");
  const channel = adapter({}, {}, path);
  const input = sink();
  await channel.start(input.consumer);
  const state = await eventually(() => input.states[0]);
  assert.equal(state.status, "failed");
  assert.match((state.detail ?? assert.fail("Expected state.detail")), /状态目录可写/);
  assert.deepEqual(api.calls.map(call => call.method), ["getMe"]);
});

test("doctor 打印实际代理、配置权限、webhook 和群聊隐私，且只查两项 API", async t => {
  const { api, config, directory } = await fixture(t);
  const proxy = await fakeConnect(t, api.port);
  const dataDir = join(directory, "pa");
  const stateDir = join(dataDir, "pa-imgateway", "telegram");
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, "config.json");
  const password = "only-synthetic-pass";
  api.identity.first_name = `我的助理 ${password}\n ${encodeURIComponent(config.token)}`;
  await writeFile(path, JSON.stringify({
    ...config, proxy: `http://fake-user:${password}@127.0.0.1:${proxy.port}`,
  }), { mode: 0o644 });
  api.webhook = `https://mock.invalid/webhook/${config.token}`;
  const run = promisify(execFile);
  const args = [new URL("../bin/doctor.ts", import.meta.url).pathname];
  const env: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: directory };
  delete env.PA_DATA_DIR;
  const result = await run(process.execPath, args, { env, timeout: 4_000 });
  assert(result.stdout.includes(path));
  assert.match(result.stdout, /http:\/\/127\.0\.0\.1/);
  assert.match(result.stdout, /getMe 成功/);
  assert.match(result.stdout, /当前 Bot 是 @pa_fake_bot（我的助理 \[已隐藏\] \[已隐藏\]）/);
  assert.match(result.stdout, /在 Telegram 打开 @pa_fake_bot，点「开始」.*完成配对/);
  assert.match(result.stdout, /已设置 webhook/);
  assert.match(result.stdout, /群聊隐私模式已开启/);
  assert.match(result.stderr, /权限不是 0600/);
  assert(!JSON.stringify(result).includes(password));
  assert(!JSON.stringify(result).includes(config.token));
  assert(!JSON.stringify(result).includes(encodeURIComponent(config.token)));
  assert.deepEqual(api.calls.map(call => call.method), ["getMe", "getWebhookInfo"]);
  assert.equal(proxy.records.length, 1);

  api.hooks.set("getMe", (_call, res) => reject(res, 401, `不要输出 ${config.token}`));
  await assert.rejects(run(process.execPath, [...args, "--data-dir", dataDir], {
    env: { ...env, PA_DATA_DIR: directory }, timeout: 4_000,
  }), (error: unknown) => {
    const failure = error as { code: number; stderr: string };
    assert.equal(failure.code, 1);
    assert.match(failure.stderr, /BotFather/);
    assert(!failure.stderr.includes(config.token));
    return true;
  });
  assert.deepEqual(api.calls.map(call => call.method), ["getMe", "getWebhookInfo", "getMe"]);
});

test("依赖清单与锁文件移除了未使用的代理库", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies);
  for (const name of ["https-proxy-agent", "socks-proxy-agent"]) {
    assert.equal(manifest.dependencies[name], undefined);
    assert.equal(lock.packages[`node_modules/${name}`], undefined);
  }
});

test("DSH 插件配置不全则 unavailable；卸载先注销，再等待 stop", async t => {
  const { api, config, directory } = await fixture(t);
  const states: string[] = [];
  const disposers: Array<() => void | Promise<void>> = [];
  let registered: ChannelAdapter | undefined;
  const paImGateway: Pick<PaImGateway, "register" | "unavailable"> = {
    register(adapter) {
      registered = adapter;
      states.push("register");
      const stop = adapter.stop.bind(adapter);
      adapter.stop = async () => { states.push("stop"); await stop(); };
      return () => { states.push("unregister"); };
    },
    unavailable(id, detail) {
      states.push(`unavailable:${id}`);
      assert.match(detail, /config\.json/);
      return () => { states.push("available"); };
    },
  };
  const ctx = {
    paImGateway,
    logger: () => ({ warn: (message: string) => { assert.match(message, /config\.json/); } }),
    effect: (execute: () => () => void | Promise<void>) => { disposers.push(execute()); },
  } as unknown as Context;
  assert.equal(name, "pa-imgateway-telegram");
  assert.deepEqual(inject, ["paImGateway"]);
  assert.equal(Config({ dataDir: directory }).dataDir, directory);

  apply(ctx, { dataDir: directory });
  assert.deepEqual(states, ["unavailable:telegram"]);
  await (disposers.pop() ?? assert.fail("Expected disposers.pop"))();
  const path = join(directory, "pa-imgateway", "telegram");
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "config.json"), JSON.stringify(config), { mode: 0o600 });
  apply(ctx, { dataDir: directory });
  assert.deepEqual(states, ["unavailable:telegram", "available", "register"]);
  assert.equal(api.calls.length, 0);
  assert.equal(registered?.capabilities.idempotentSend, true);
  await (disposers.pop() ?? assert.fail("Expected disposers.pop"))();
  assert.deepEqual(states.slice(-2), ["unregister", "stop"]);
});

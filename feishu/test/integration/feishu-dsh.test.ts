import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { APP_ID, FAKE_SECRET, FakeFeishu, envelope, message } from "../fake-feishu/server.ts";
import { fakeModel, wireText } from "./model.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const host = resolve(root, process.env.PA_TEST_HOST ?? "../gateway");
const installed = join(host, "node_modules");
const standalone = resolve(root, "../dsh/node_modules");
const modules = process.env.PA_TEST_DSH_NODE_MODULES ?? (existsSync(join(standalone, "@deepseek-ai/dsh/lib/bin.js"))
  ? standalone : installed);
const dsh = join(modules, "@deepseek-ai/dsh/lib/bin.js");
const cli = join(host, "packages/dsh/lib/bin/pa-imgateway.js");
const execute = promisify(execFile);
const json = JSON.stringify;
const chat = "oc_integration";
const syntheticModelCredential = "loopback-model-fixture";

interface CardNode {
  tag?: string;
  content?: string;
  text?: string | CardNode;
  title?: CardNode;
  header?: CardNode;
  body?: CardNode;
  elements?: CardNode[];
  columns?: CardNode[];
  behaviors?: { value?: { pa: number; b: string } }[];
}

function textOf(node: CardNode | string | undefined): string {
  if (typeof node === "string") return node;
  if (!node) return "";
  return [node.content, textOf(node.header), textOf(node.title), textOf(node.text), textOf(node.body),
    ...(node.elements ?? []).map(textOf)].filter(Boolean).join("\n");
}

const text = (item: { content: string }) => textOf(JSON.parse(item.content) as CardNode);

async function waitFor<T>(probe: () => T | false | undefined | Promise<T | false | undefined>,
  label: string, diagnostics?: () => string, timeout = 12_000): Promise<T> {
  const end = performance.now() + timeout;
  for (;;) {
    const result = await probe();
    if (result !== false && result !== undefined) return result;
    assert(performance.now() < end, `${label}${diagnostics?.() ?? ""}`);
    await delay(20);
  }
}

// The isolated profile and CLI boot pattern follow the host's MIT-licensed
// packages/dsh/test/integration fixture. Both channel bundles are real builds.
async function environment(t: TestContext) {
  assert(existsSync(dsh), "缺少 DSH 0.2.2-rc.5，设置 PA_TEST_DSH_NODE_MODULES");
  assert(existsSync(cli), "需要先在 ../gateway 构建 @pa-imgateway/dsh");
  assert(existsSync(join(root, "lib/plugin.js")), "请先运行 npm run build");
  const temporary = join(root, ".tmp");
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(temporary, "feishu-dsh-"));
  const home = join(directory, "dsh");
  const data = join(directory, "data");
  const profile = join(home, "profiles", "pa-feishu-test");
  const packages = join(profile, "node_modules", "@pa-imgateway");
  await mkdir(packages, { recursive: true });
  await symlink(join(modules, "@deepseek-ai"), join(profile, "node_modules", "@deepseek-ai"), "dir");
  await symlink(join(host, "packages/dsh"), join(packages, "dsh"), "dir");
  await symlink(root, join(packages, "feishu"), "dir");
  await writeFile(join(profile, "package.json"), json({
    name: "pa-feishu-test", type: "module", private: true,
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@pa-imgateway/dsh", "@pa-imgateway/feishu"] } },
  }));
  const tool = join(profile, "tool.js");
  await copyFile(new URL("./tool.js", import.meta.url), tool);
  const model = fakeModel();
  const listening = once(model.server, "listening");
  model.server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => { model.server.closeAllConnections(); model.server.close(); });
  const address = model.server.address();
  assert(address && typeof address === "object");
  const server = new FakeFeishu();
  await server.start();
  t.after(() => server.stop());
  const env = {
    PATH: process.env.PATH, HOME: directory, TMPDIR: directory, XDG_CONFIG_HOME: join(directory, "xdg"),
    XDG_CACHE_HOME: join(directory, "cache"), DSH_HOME: home, DSH_AGENTS_HOME: join(directory, "agents"),
    PA_DATA_DIR: data, DSH_TELEMETRY_DISABLED: "1", PA_TEST_LOCAL_AUTH: syntheticModelCredential,
  };
  const run = async (file: string, ...args: string[]) => (await execute(process.execPath, [file, ...args], { env, cwd: directory })).stdout;
  assert.match(await run(dsh, "--version"), /^0\.2\.2-rc\.5\s*$/);
  const status = () => run(cli, "status");
  const config = join(data, "pa-imgateway", "feishu", "config.json");
  const configure = async () => {
    await mkdir(dirname(config), { recursive: true, mode: 0o700 });
    await writeFile(config, json({ appId: APP_ID, appSecret: FAKE_SECRET, domain: server.url }), { mode: 0o600 });
  };
  const patch = join(directory, "patch.yml");
  await writeFile(patch, `
- id: hmr
  disabled: true
- id: session-title-llm
  disabled: true
- id: llm-deepseek
  disabled: true
- id: agent-default-model
  config:
    provider: pa-test
    model: model-fixture
- id: llm-pi-ai
  config:
    providers:
      pa-test:
        api: openai-completions
        baseURL: http://127.0.0.1:${address.port}/v1
        apiKeyEnv: PA_TEST_LOCAL_AUTH
        retryPolicy: { mode: normal, maxRetries: 0 }
        models:
          - id: model-fixture
            name: Model Fixture
            contextWindow: 65536
            maxTokens: 4096
            input: [text, image]
- id: pa-imgateway
  config:
    dataDir: ${json(data)}
    approval: { timeoutMs: 10000 }
- insert:
    - id: pa-feishu-integration-tool
      name: ${json(tool)}
`);

  let logs = "";
  const diagnostics = () => "\n" + logs.replaceAll(FAKE_SECRET, "[fixture]").replaceAll(syntheticModelCredential, "[fixture]");
  const wait = <T>(probe: () => T | false | undefined | Promise<T | false | undefined>, label: string) =>
    waitFor(probe, label, diagnostics);
  async function boot() {
    logs = "";
    const child = spawn(process.execPath, [dsh, "--profile", "pa-feishu-test", "--patch", patch], {
      cwd: directory, env, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", (bytes: Buffer) => { logs = (logs + bytes.toString()).slice(-4_500); });
    const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    const ready = Promise.withResolvers<void>();
    const warnings: string[] = [];
    let executions = 0;
    child.on("message", (event: { ready?: boolean; toolExecuted?: boolean; feishuWarning?: string }) => {
      if (event.ready) ready.resolve();
      if (event.toolExecuted) executions++;
      if (event.feishuWarning) warnings.push(event.feishuWarning);
    });
    const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
      child.kill(signal);
      if (await Promise.race([exited, delay(2_500, false, { ref: false })]) === false) child.kill("SIGKILL");
      return exited;
    };
    t.after(() => stop());
    await Promise.race([ready.promise, exited.then(() => assert.fail("DSH 启动时退出" + diagnostics())),
      delay(10_000, undefined, { ref: false }).then(() => assert.fail("DSH 启动超时" + diagnostics()))]);
    return { stop, executions: () => executions, warnings };
  }

  const say = async (id: string, prompt: string, eventId?: string) => {
    assert.equal((await server.push(message(id, { chat, content: { text: prompt }, eventId }))).code, 200);
  };
  const published = () => [...server.messages.values()];
  const find = (needle: string) => wait(() => published().find(item => text(item).includes(needle)), "飞书未收到 " + needle);
  const connected = () => wait(async () => server.ws.clients.size === 1 && /feishu\s+已连接/.test(await status()),
    "飞书通道未连接");
  const pair = async (prompt = "你好") => {
    await say("om_pair_initial", prompt);
    const pairing = await find("pa-imgateway pair");
    const code = text(pairing).match(/pa-imgateway pair ([A-Z2-9]{6})/)?.[1];
    assert(code, "配对提示应包含六位配对码");
    assert.match(await run(cli, "pair", code), /绑好了/);
    await find("绑好了");
    await find("收到 " + prompt);
  };
  const click = async (card: { content: string; id: string }, label: string) => {
    const data = JSON.parse(card.content) as CardNode;
    const value = data.body?.elements?.find(element => element.tag === "column_set")?.columns
      ?.flatMap(column => column.elements ?? []).find(element => textOf(element.text) === label)
      ?.behaviors?.find(behavior => behavior.value?.pa === 1)?.value;
    assert(value, "审批卡上缺少按钮 " + label);
    const response = await server.push(envelope("card.action.trigger", {
      action: { value }, operator: { open_id: "ou_owner" },
      context: { open_chat_id: chat, open_message_id: card.id },
    }, `event_${card.id}`));
    assert.deepEqual(response, { code: 200, data: { toast: { type: "success", content: "收到" } } });
  };
  return { boot, connected, status, configure, wait, model, server, pair, find, say, published, click };
}

test("真实 DSH 配置补齐、CLI 配对、文字气泡、正文不转发、图片进模型", { timeout: 40_000 }, async t => {
  const env = await environment(t);
  const missing = await env.boot();
  await env.wait(async () => /通道网关正在运行[\s\S]*feishu\s+未配置[\s\S]*config\.json/.test(await env.status()),
    "CLI 未报告缺少飞书配置");
  assert.equal(env.server.endpoints, 0);
  assert.deepEqual(await missing.stop(), [0, null]);

  await env.configure();
  const app = await env.boot();
  await env.connected();
  await env.pair();
  await env.say("om_short", "今天怎么样");
  assert.equal((await env.find("收到 今天怎么样")).type, "text");

  env.server.resources.set("img_integration", {
    // Same 2x2 PNG fixture as the host conformance driver.
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC", "base64"),
    mime: "image/png",
  });
  assert.equal((await env.server.push(message("om_image", { chat, type: "image", content: { image_key: "img_integration" } }))).code, 200);
  await env.wait(() => env.model.requests.some(history => history.some(m => m.role === "user" && Array.isArray(m.content) &&
    m.content.some(block => block.type === "image_url" && block.image_url?.url.startsWith("data:image/png;base64,")))),
  "模型请求缺少内联 PNG");
  await env.find("看到了图片");
  assert(env.published().every(item => !text(item).includes("正文留在网页")));
  assert.deepEqual(await app.stop(), [0, null]);
});

test("真实 DSH 缺下载权限时 CLI、模型和主人能看到说明，补权限后重发图片成功", { timeout: 35_000 }, async t => {
  const env = await environment(t);
  await env.configure();
  const app = await env.boot();
  await env.connected();
  await env.pair();
  for (const scope of ["im:message", "im:message:readonly", "im:message.history:readonly"]) {
    env.server.permissions.delete(scope);
  }
  env.server.resources.set("img_scope_test", {
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC", "base64"),
    mime: "image/png",
  });
  const push = (id: string) => env.server.push(message(id, { chat, type: "image", content: { image_key: "img_scope_test" } }));
  assert.equal((await push("om_image_denied")).code, 200);
  await env.find("缺少权限 im:message:readonly");
  assert.deepEqual(app.warnings, ["飞书下载附件失败（code=99991672，HTTP 400）。"]);
  const denied = env.model.requests.flat().find(m => m.role === "user" && wireText(m).includes("缺少权限 im:message:readonly"));
  assert(denied);
  assert.match(wireText(denied), /创建版本并发布.*请重发这条消息/);
  assert.doesNotMatch(wireText(denied), /https?:|img_scope_test/);
  assert.match(await env.status(), /feishu\s+已连接[\s\S]*缺少权限 im:message:readonly/);
  env.server.permissions.add("im:message:readonly");
  assert.equal((await push("om_image_resent")).code, 200);
  await env.find("看到了图片");
  assert.ok(env.model.requests.some(history => history.some(m => m.role === "user" && Array.isArray(m.content) &&
    m.content.some(block => block.type === "image_url" && block.image_url?.url.startsWith("data:image/png;base64,")))));
  const status = await env.status();
  assert.match(status, /feishu\s+已连接/);
  assert.doesNotMatch(status, /缺少权限 im:message:readonly/);
  assert.equal(env.server.requests.filter(req => req.path.includes("/om_image_denied/resources/")).length, 1);
  assert.deepEqual(await app.stop(), [0, null]);
});

test("真实 DSH 工具 ask 可从飞书同意或拒绝，同一张卡更新结果并保留摘要", { timeout: 35_000 }, async t => {
  const env = await environment(t);
  await env.configure();
  const app = await env.boot();
  await env.connected();
  await env.pair();
  const starting = () => env.published().filter(item => item.type === "interactive" && text(item).includes("确认发送这一条测试消息"));
  for (const [index, [button, label, expected]] of ([["allow", "同意", /已同意/], ["reject", "不同意", /没同意|已拒绝/]] as const).entries()) {
    await env.say(`om_ask_${button}`, `ask-${button}`);
    const card = await env.wait(() => starting()[index], "没有收到工具审批卡");
    await env.click(card, label);
    await env.wait(() => card.editCount > 0 && expected.test(text(card)), "审批结果没有编辑原卡");
    assert.match(text(card), /确认发送这一条测试消息/);
    assert.doesNotMatch(card.content, /"tag":"button"/);
    await env.find(`审批轮结束 ask-${button}`);
  }
  assert.equal(app.executions(), 1);
  assert.deepEqual(await app.stop(), [0, null]);
});

test("真实 DSH 断开 WS 后重连补投，SIGKILL 重启后恢复历史且不重复回复", { timeout: 35_000 }, async t => {
  const env = await environment(t);
  await env.configure();
  const first = await env.boot();
  await env.connected();
  await env.pair("请记住蓝色星星");

  env.server.discoveryCode = 1;
  env.server.disconnect();
  await env.wait(async () => /feishu\s+正在重连/.test(await env.status()), "DSH 未报告重连");
  const resent = message("om_backlog", { chat, content: { text: "断网期间的消息" } });
  env.server.discoveryCode = 0;
  await env.connected();
  assert.equal((await env.server.push(resent)).code, 200);
  await env.find("收到 断网期间的消息");

  assert.deepEqual(await first.stop("SIGKILL"), [null, "SIGKILL"]);
  const restarted = await env.boot();
  await env.connected();
  await env.say("om_pair_initial", "请记住蓝色星星", "event_replayed_after_kill");
  assert.equal((await env.server.push(resent)).code, 200);
  await env.say("om_remember", "还记得什么");
  await env.find("记得蓝色星星");
  assert.equal(env.published().filter(item => text(item) === "收到 请记住蓝色星星").length, 1);
  assert.equal(env.published().filter(item => text(item) === "收到 断网期间的消息").length, 1);
  const history = env.model.requests.at(-1);
  assert(history);
  assert.equal(history.filter(m => m.role === "user" && wireText(m) === "请记住蓝色星星").length, 1);
  assert.deepEqual(await restarted.stop(), [0, null]);
});

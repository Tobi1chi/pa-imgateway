import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { Store } from "../../../core/src/store.ts";
import type { ApprovalOutcome, InboundAction, UserMessage } from "../../../core/src/index.ts";
import type { SentItem } from "../../../conformance/src/index.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const nodeModules = join(root, "node_modules");
const dsh = join(nodeModules, "@deepseek-ai/dsh/lib/bin.js");
const cli = join(root, "packages/dsh/lib/bin/pa-imgateway.js");
const fixture = fileURLToPath(new URL("./fixture.ts", import.meta.url));
const modelIpc = fileURLToPath(new URL("./model-ipc.ts", import.meta.url));
const execute = promisify(execFile);
const q = JSON.stringify;

interface WireMessage {
  role: string;
  content?: string | { type: string; text?: string; image_url?: { url: string } }[];
}
interface Stats {
  received: UserMessage[]; actions: InboundAction[]; decisions: ApprovalOutcome[]; executions: number; assistantEvents: string[];
  turnEnds: { key: string; kind: string; code?: string }[];
  registrations: number; cancellations: number; live: boolean; webPending: boolean; turns: number;
  recipient?: { id: string; priority: number; relayChannels: string };
}

function model() {
  const requests: WireMessage[][] = [];
  let serial = 0;
  const firstSteer = Promise.withResolvers<void>();
  const respond = async (raw: string) => {
    const body = JSON.parse(raw) as { messages: WireMessage[]; model: string };
    requests.push(body.messages);
    const lastHuman = body.messages.findLastIndex(message => message.role === "user"
      && !(typeof message.content === "string" && message.content.startsWith("<system-reminder>")));
    const last = body.messages[lastHuman];
    const prompt = typeof last?.content === "string" ? last.content : last?.content?.map(block => block.text).join("") ?? "";
    if (prompt === "steer-first") await firstSteer.promise;
    const images = Array.isArray(last?.content) && last.content.some(block => block.type === "image_url");
    const call = prompt.startsWith("ask-") && !body.messages.slice(lastHuman + 1).some(m => m.role === "tool");
    const history = body.messages.some(m => m.role === "user" && typeof m.content === "string" && m.content.includes("记住星星"));
    const answer = images ? "看到了图片" : call ? "" : prompt.startsWith("ask-") ? "审批轮结束"
      : prompt === "还记得吗" ? (history ? "记得星星" : "没见过星星") : `收到 ${prompt}`;
    const id = `chatcmpl-fixture-${++serial}`;
    const chunks: string[] = [];
    const chunk = (delta: object, finish_reason: string | null) => {
      chunks.push(`data: ${q({ id, model: body.model, created: 1, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    };
    chunk({ role: "assistant" }, null);
    if (call) {
      chunk({ content: "这是中间工具步骤" }, null);
      chunk({ tool_calls: [{ index: 0, id: `call_${serial}`, type: "function",
        function: { name: "fixture_send", arguments: q({ recipient: "测试收件人", apiKey: "伪造值不可展示" }) } }] }, null);
    } else if (prompt !== "agentmsg-empty-response") chunk({ content: answer }, null);
    chunk({}, call ? "tool_calls" : "stop");
    return chunks.join("") + "data: [DONE]\n\n";
  };
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end(); return;
    }
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(chunk);
    const result = await respond(Buffer.concat(body).toString());
    response.writeHead(200, { "Content-Type": "text/event-stream" }).end(result);
  });
  return { server, respond, requests, firstSteer };
}

async function eventually<T>(probe: () => Promise<T | undefined | false>, why: string, diagnostics?: () => string): Promise<T> {
  const deadline = Date.now() + 12_000;
  while (true) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    assert(Date.now() < deadline, `${why}${diagnostics?.() ?? ""}`);
    await delay(15);
  }
}

async function environment(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "pa-dsh-integration-"));
  const home = join(directory, "dsh");
  const dataDir = join(directory, "data");
  const profile = join(home, "profiles", "pa-imgateway-test");
  await mkdir(profile, { recursive: true });
  await symlink(nodeModules, join(profile, "node_modules"), "dir");
  await writeFile(join(profile, "package.json"), q({
    name: "pa-imgateway-test", private: true, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@pa-imgateway/dsh"] } },
  }));
  const fake = model();
  const ipcModel = process.env.PA_TEST_MODEL_TRANSPORT === "ipc";
  let port = 1;
  if (!ipcModel) {
    fake.server.listen(0, "127.0.0.1");
    await once(fake.server, "listening");
    const address = fake.server.address();
    assert(address && typeof address === "object");
    port = address.port;
  }
  t.after(() => { fake.firstSteer.resolve(); fake.server.closeAllConnections(); fake.server.close(); });
  const env = {
    PATH: process.env.PATH,
    HOME: directory, TMPDIR: directory, XDG_CONFIG_HOME: join(directory, "xdg"),
    DSH_HOME: home, DSH_AGENTS_HOME: join(directory, "agents"),
    PA_DATA_DIR: dataDir, DSH_TELEMETRY_DISABLED: "1",
    PA_TEST_LOCAL_AUTH: "fixture-value",
  };
  const cliRun = async (...args: string[]) => (await execute(process.execPath, [cli, ...args], { env })).stdout;
  let bootNumber = 0;

  async function boot(opts: { timeout?: number; holdLoader?: boolean; unsupportedMaxAttempts?: number } = {}) {
    const patch = join(directory, `patch-${++bootNumber}.yml`);
    const disabled = ["hmr", "session-title-llm", "llm-deepseek"];
    await writeFile(patch, `
${disabled.map(id => `- id: ${id}\n  disabled: true`).join("\n")}
- id: agent-default-model
  config:
    provider: pa-test
    model: model-fixture
- id: llm-pi-ai
  config:
    providers:
      pa-test:
        api: openai-completions
        baseURL: http://127.0.0.1:${port}/v1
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
    dataDir: ${q(dataDir)}
    relay: { streaming: off }
    delivery: { unsupportedMaxAttempts: ${opts.unsupportedMaxAttempts ?? 5} }
    approval: { timeoutMs: ${opts.timeout ?? 2400} }
- insert:
    - id: pa-imgateway-fixture
      name: ${q(fixture)}
`);
    const child = spawn(process.execPath, [...(ipcModel ? ["--import", modelIpc] : []), dsh, "--profile", "pa-imgateway-test", "--patch", patch], {
      cwd: directory, env: { ...env, ...(opts.holdLoader ? { PA_FIXTURE_HOLD_LOADER: "1" } : {}) }, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let logs = "";
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", (value: Buffer) => { logs = (logs + value.toString()).slice(-3500); });
    const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    t.after(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      await Promise.race([exited, delay(2500, "timeout", { ref: false })]).then(value => {
        if (value === "timeout") child.kill("SIGKILL");
      });
      await exited;
    });
    const ready = Promise.withResolvers<void>();
    let nextId = 0;
    const pending = new Map<number, PromiseWithResolvers<unknown>>();
    child.on("message", (message: { ready?: boolean; id?: number; value?: unknown; failure?: string; fixtureModelId?: number; raw?: string }) => {
      if (ipcModel && message.fixtureModelId !== undefined && message.raw !== undefined) {
        const reply = (body?: string) => {
          if (child.connected) child.send({ fixtureModelId: message.fixtureModelId, body }, () => {});
        };
        void fake.respond(message.raw).then(reply, () => reply());
        return;
      }
      if (message.ready) ready.resolve();
      if (message.id === undefined) return;
      const work = pending.get(message.id);
      pending.delete(message.id);
      if (message.failure) work?.reject(new Error(message.failure));
      else work?.resolve(message.value);
    });
    void exited.then(() => {
      for (const work of pending.values()) work.reject(new Error("DSH 子进程退出"));
      pending.clear();
    });
    await Promise.race([ready.promise, exited.then(() => { throw new Error(`DSH 未启动\n${logs}`); }),
      delay(10_000, undefined, { ref: false }).then(() => { throw new Error(`DSH 启动超时\n${logs}`); })]);
    function cmd<T>(name: string, data?: unknown): Promise<T> {
      const id = ++nextId;
      const work = Promise.withResolvers<unknown>();
      pending.set(id, work);
      child.send({ id, name, data }, error => { if (error) work.reject(error); });
      return work.promise as Promise<T>;
    }
    const sent = () => cmd<SentItem[]>("sent");
    const edits = () => cmd<SentItem[]>("edits");
    const stats = () => cmd<Stats>("stats");
    const wait = <T>(probe: () => Promise<T | undefined | false>, label: string) => eventually(probe, label, () => `\n${logs}`);
    const find = (text: string) => wait(async () => (await sent()).find(item => item.message.text.includes(text)), `未收到 ${text}`);
    const card = (index = 0) => wait(async () => (await sent()).filter(item => item.message.buttons?.length && item.message.presentation?.kind === "approval")[index], "未收到审批卡");
    const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
      child.kill(signal);
      return exited;
    };
    return { child: child as ChildProcess, cmd, sent, edits, stats, find, card, wait, stop };
  }
  const pair = async (app: Awaited<ReturnType<typeof boot>>, text = "第一次来", expectReply = true) => {
    const id = await app.cmd<string>("say", text);
    const prompt = await app.find("pa-imgateway pair");
    const code = prompt.message.text.match(/pa-imgateway pair ([A-Z2-9]{6})/)?.[1];
    assert(code, "配对提示里缺少六位码");
    assert.match(await cliRun("pair", code), /绑好了/);
    await app.find("绑好了");
    if (expectReply) await app.find(`收到 ${text}`);
    return id;
  };
  return { boot, pair, cliRun, fake, dataDir };
}

test("真 DSH 配对、无 agentmsg 的 followup、模型回复和图片", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  await app.cmd("say", "你好 DSH");
  await app.find("收到 你好 DSH");
  await app.cmd("image");
  await app.find("看到了图片");
  assert(env.fake.requests.some(messages => messages.some(m => Array.isArray(m.content)
    && m.content.some(part => part.type === "image_url" && part.image_url?.url.startsWith("data:image/")))));
  assert.match(await env.cliRun("status"), /正在运行/);
  assert.deepEqual(await app.stop(), [0, null]);
  assert.match(await env.cliRun("status"), /未运行/);
});

test("paAgentmsg 晚绑定及替换、userMessage 和 recipient.deliver，不主动创建 agent", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await app.cmd("agentmsg", true);
  const first = await env.pair(app, "交给服务", false);
  await app.wait(async () => (await app.stats()).received.some(m => m.id === first), "暂存消息没交给服务");
  assert.equal((await app.stats()).live, false);
  assert.equal(env.fake.requests.length, 0);
  assert.equal((await app.cmd<{ delivered: boolean }>("service-deliver", { key: "agentmsg-out", text: "服务给你的消息", urgent: false })).delivered, true);
  await app.find("服务给你的消息");
  await app.cmd("agentmsg", true);
  const state = await app.stats();
  assert.deepEqual(state.recipient, { id: "pa-imgateway", priority: 0, relayChannels: "all" });
  assert.equal(state.registrations, 2);
  assert.equal(state.cancellations, 1);
  await app.cmd("agentmsg", false);
  assert.equal((await app.stats()).cancellations, 2);
  await app.cmd("say", "服务卸载以后");
  await app.find("收到 服务卸载以后");
  assert.deepEqual(await app.stop(), [0, null]);
});

test("真 DSH 通过 paAgentmsg 原样 steer 按钮 ID，回原群聊，失败轮次不发网关提示", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  await app.cmd("agentmsg", "steer");
  const source = await app.cmd<string>("say-in", { text: "群里准备按钮", conversation: "button-group", group: true });
  assert.equal((await app.find("收到 群里准备按钮")).message.conversation, "button-group");
  const cardKey = "agentmsg-button";
  assert.equal((await app.cmd<{ delivered: boolean }>("service-deliver", {
    key: cardKey, text: "用按钮确认", inReplyTo: source, urgent: false, buttons: [{ id: "confirm", label: "确认" }],
  })).delivered, true);
  const card = await app.find("用按钮确认");
  await app.cmd("click", { id: card.messageId, button: card.message.buttons![0].id });
  const reply = await app.find("收到 按钮 confirm");
  assert.equal(reply.message.conversation, "button-group");
  assert.equal(reply.message.replyTo, card.messageId);
  const action = (await app.stats()).actions[0];
  assert.match(action.id, /^action:feishu:action:/);
  assert.equal(action.key, cardKey);
  assert.equal(action.buttonId, "confirm");

  await app.cmd("say", "agentmsg-empty-response");
  const failed = await app.wait(async () =>
    (await app.stats()).turnEnds.find(end => end.kind === "error" && end.code === "EMPTY_RESPONSE"), "没收到真实 DSH 的失败轮次");
  const store = new Store(join(env.dataDir, "pa-imgateway", "gateway"));
  t.after(() => store.close());
  assert(!store.get("SELECT 1 FROM outbox WHERE key=?", failed.key));
  assert(!(await app.sent()).some(item => item.message.text.includes("刚才出了点岔子")));
  assert.deepEqual(await app.stop(), [0, null]);
});

test("仅识别 paMessage 来源，网页、旧格式和 voice 来源均不转发", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  await app.cmd("agentmsg", true);
  const id = await app.cmd<string>("say", "从通道来");
  await app.wait(async () => (await app.stats()).received.some(m => m.id === id), "没有待回复消息");
  await app.cmd("web-say", "网页输入独有");
  await app.wait(async () => (await app.stats()).assistantEvents.includes("收到 网页输入独有"), "网页轮未完成");
  await app.cmd("legacy-say", id);
  await app.wait(async () => (await app.stats()).assistantEvents.includes("收到 旧来源格式"), "旧来源轮未完成");
  await app.cmd("explicit-say", { text: "音频通道独有", id, channel: "voice", conversation: "dm" });
  await app.wait(async () => (await app.stats()).assistantEvents.includes("收到 音频通道独有"), "voice 轮未完成");
  await app.cmd("explicit-say", { text: "明确通道来源", id, channel: "feishu", conversation: "dm" });
  await app.find("收到 明确通道来源");
  assert(!(await app.sent()).some(item => /网页输入独有|旧来源格式|音频通道独有/.test(item.message.text)));
  assert.deepEqual(await app.stop(), [0, null]);
});

test("真 DSH 工具 ask 由卡片同意、拒绝、超时，参数打码且中间工具文本不转发", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot({ timeout: 1600 });
  await env.pair(app);
  for (const [index, expected] of (["allowed-once", "rejected", "rejected"] as const).entries()) {
    await app.cmd("say", `ask-${index}`);
    const card = await app.card(index);
    assert.match(card.message.text, /\*\*apiKey\*\*： •••/);
    assert.match(card.message.text, /\*\*recipient\*\*： 测试收件人/);
    assert.equal(card.message.presentation?.title, "发一条测试消息");
    assert.equal(card.message.text.split("\n\n")[0], card.message.presentation?.title);
    assert.equal(card.message.text.split("发一条测试消息").length - 1, 1);
    assert.match(card.message.text, /工具：fixture_send\n\n[^\n]+内没回的话，我就先不做。$/);
    assert(!card.message.text.includes("伪造值不可展示"));
    if (index < 2) await app.cmd("click", { id: card.messageId, button: card.message.buttons![index].id });
    await app.wait(async () => (await app.stats()).decisions.length > index, "审批没有结果");
    assert.equal((await app.stats()).decisions[index], expected);
    await app.wait(async () => (await app.sent()).filter(item => item.message.text === "审批轮结束").length > index, "没有最终回复");
  }
  assert.equal((await app.stats()).executions, 1);
  assert(!(await app.sent()).some(item => item.message.text.includes("这是中间工具步骤")));
  assert((await app.edits()).some(item => item.message.text.includes("没回，我就先不做了")));
  assert.deepEqual(await app.stop(), [0, null]);
});

test("网页先给出有效决定时撤回通道审批", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  await app.cmd("web-mode", true);
  await app.cmd("say", "ask-web");
  await app.card();
  await app.wait(async () => (await app.stats()).webPending, "未启动网页应答端");
  await app.cmd("web-answer", "allowed-once");
  await app.wait(async () => (await app.edits()).some(item => item.message.text.includes("在网页上处理了")), "没有撤回通道审批");
  assert.deepEqual((await app.stats()).decisions, ["allowed-once"]);
  assert.deepEqual(await app.stop(), [0, null]);
});

test("SIGKILL 后 DSH 恢复历史、作废审批并补发队列", { timeout: 35_000 }, async t => {
  const env = await environment(t);
  const before = await env.boot({ timeout: 30_000 });
  const original = await env.pair(before, "记住星星");
  await before.cmd("say", "ask-restart");
  await before.card();
  await before.cmd("disconnect");
  const queued = await before.cmd<{ reason: string }>("deliver", { key: "persisted", text: "重启后发给我", urgent: false });
  assert.equal(queued.reason, "queued");
  assert.deepEqual(await before.stop("SIGKILL"), [null, "SIGKILL"]);
  // Simulate a crash after DSH flush but before the host marked its delivery complete.
  const store = new Store(join(env.dataDir, "pa-imgateway", "gateway"));
  store.run("UPDATE inbox SET state='pending',due=0 WHERE id=?", original);
  store.close();
  const app = await env.boot();
  await app.find("重启后发给我");
  const restarted = await app.wait(async () => (await app.edits()).find(item => item.message.text.includes("PA 重启过")), "没有作废重启前的审批");
  assert.equal(restarted.message.presentation?.title, "已取消：发一条测试消息");
  assert.equal(restarted.message.text.split("发一条测试消息").length - 1, 1);
  assert(!(await app.sent()).some(item => item.message.buttons?.length && item.message.presentation?.kind === "approval"));
  await app.cmd("say", "还记得吗");
  await app.find("记得星星");
  assert.equal(env.fake.requests.at(-1)!.filter(message => message.role === "user" && message.content === "记住星星").length, 1);
  assert.deepEqual(await app.stop(), [0, null]);
});

test("子 agent 的工具 ask 也交给通道，回复继续留在子会话", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  await app.cmd("subagent");
  const card = await app.card();
  await app.cmd("click", { id: card.messageId, button: card.message.buttons![0].id });
  await app.wait(async () => (await app.stats()).executions === 1, "子 agent 的工具未获准");
  assert.deepEqual((await app.stats()).decisions, ["allowed-once"]);
  assert(!(await app.sent()).some(item => item.message.text === "审批轮结束"));
  assert.deepEqual(await app.stop(), [0, null]);
});

test("真实 loader 完成前不投递，晚装入的 paAgentmsg 接住启动入站", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot({ holdLoader: true });
  const id = await env.pair(app, "启动先到的消息", false);
  assert.equal((await app.stats()).live, false);
  assert.equal(env.fake.requests.length, 0);
  await app.cmd("agentmsg", true);
  assert.equal((await app.stats()).received.length, 0);
  await app.cmd("finish-loader");
  await app.wait(async () => (await app.stats()).received.some(m => m.id === id), "晚加载服务未收到启动消息");
  assert.equal((await app.stats()).live, false);
  assert.deepEqual(await app.stop(), [0, null]);
});

test("同一真 DSH 轮 steer 到另一会话，完整前段和最终段各归原会话", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const before = (await app.stats()).turns;
  await app.cmd("agentmsg", true);
  const first = await app.cmd<string>("say-in", { text: "steer-first", conversation: "alpha" });
  await app.wait(async () => (await app.stats()).received.some(m => m.id === first), "第一条未进入服务");
  await app.cmd("explicit-say", { text: "steer-first", id: first, channel: "feishu", conversation: "alpha" });
  await app.wait(async () => env.fake.requests.some(messages => messages.some(m => m.content === "steer-first")), "第一步尚未向模型请求");
  const second = await app.cmd<string>("say-in", { text: "steer-second", conversation: "beta" });
  await app.wait(async () => (await app.stats()).received.some(m => m.id === second), "第二条未进入服务");
  await app.cmd("explicit-say", { text: "steer-second", id: second, channel: "feishu", conversation: "beta" });
  env.fake.firstSteer.resolve();
  assert.equal((await app.find("收到 steer-first")).message.conversation, "alpha");
  assert.equal((await app.find("收到 steer-second")).message.conversation, "beta");
  assert.equal((await app.stats()).turns, before + 1);
  assert.deepEqual(await app.stop(), [0, null]);
});

test("重启后查真实 DSH 持久日志，已进入会话的 main 记录不改发，未进入的交给新服务", { timeout: 30_000 }, async t => {
  const env = await environment(t);
  const before = await env.boot();
  const delivered = await env.pair(before, "之前已经进了主会话");
  assert.deepEqual(await before.stop(), [0, null]);
  const store = new Store(join(env.dataDir, "pa-imgateway", "gateway"));
  t.after(() => store.close());
  store.run("UPDATE inbox SET state='pending',due=0 WHERE id=?", delivered);
  const app = await env.boot({ holdLoader: true });
  const undelivered = await app.cmd<string>("say", "尚未进入主会话");
  assert.notEqual(undelivered, delivered);
  assert.equal(store.run("UPDATE inbox SET dispatch='main' WHERE id=?", undelivered).changes, 1);
  await app.cmd("agentmsg", true);
  await app.cmd("finish-loader");
  await app.wait(async () => (await app.stats()).received.some(m => m.id === undelivered), "未安全改道");
  assert.deepEqual((await app.stats()).received.map(m => m.id), [undelivered]);
  assert.equal((await app.stats()).live, false);
  assert.deepEqual(await app.stop(), [0, null]);
});

test("DSH 主动消息保留正文，确定性失败在 CLI 可查且可以手动重试", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot({ unsupportedMaxAttempts: 1 });
  await env.pair(app);
  const absent = { kind: "file", name: "不存在的表格.xlsx", path: join(env.dataDir, "absent.xlsx"), mime: "application/octet-stream" };
  assert.equal((await app.cmd<{ delivered: boolean }>("deliver", { key: "lost-attachment", text: "这是正文", urgent: false, attachments: [absent] })).delivered, true);
  const notice = await app.find("这是正文");
  assert.match(notice.message.text, /不存在的表格.xlsx/);
  assert.equal(notice.message.attachments, undefined);
  await app.cmd("fail-next", "unsupported");
  const rejected = { key: "cli-parked", text: "CLI 手动重试测试", urgent: false };
  assert.equal((await app.cmd<{ reason: string }>("deliver", rejected)).reason, "failed");
  assert.match(await env.cliRun("queue"), /cli-parked.*发送失败.*unsupported/);
  assert.match(await env.cliRun("status"), /失败 1.*unsupported/);
  assert.match(await env.cliRun("retry", rejected.key), /已安排重试/);
  await app.find(rejected.text);
  assert(!((await env.cliRun("queue")).includes(rejected.key)));
  assert.deepEqual(await app.stop(), [0, null]);
});

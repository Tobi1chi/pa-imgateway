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
const nodeModules = process.env.PA_TEST_DSH_NODE_MODULES ?? join(root, "node_modules");
const dsh = join(nodeModules, "@deepseek-ai/dsh/lib/bin.js");
const cli = join(root, "packages/dsh/lib/bin/pa-imgateway.js");
const fixture = fileURLToPath(new URL("./fixture.ts", import.meta.url));
const modelIpc = fileURLToPath(new URL("./model-ipc.ts", import.meta.url));
const execute = promisify(execFile);
const q = JSON.stringify;

interface WireMessage {
  role: string;
  content?: string | { type: string; text?: string; image_url?: { url: string } }[];
  tool_calls?: unknown[];
}
interface Stats {
  received: UserMessage[]; actions: InboundAction[]; decisions: ApprovalOutcome[]; executions: number; assistantEvents: string[];
  turnEnds: { turn: number; kind: string; code?: string }[];
  reminders: { text: string; replyTo?: string; web?: boolean }[];
  registrations: number; cancellations: number; live: boolean; webPending: boolean; turns: number;
  toolResults: { text: string; isError?: boolean }[]; typings: string[];
  imCalls: { session: string; text: string; options?: string[]; topic?: string }[];
  recipient?: { id: string; priority: number };
}
type ImArgs = { text: string; progress?: boolean; options?: string[]; files?: string[]; topic?: string; to?: string };
type Step = { send: ImArgs[] } | { checkFails: boolean } | { final: string } | { reasoning: string };
const plan = (...steps: Step[]) => "im-fixture " + q(steps);
const send = (...args: ImArgs[]): Step => ({ send: args });
const plain = (text: string) => plan({ final: text });
const reasoningOnly = plan({ reasoning: "没有要回复的正文" });
const toolResult = (text: string, isError = false) => ({ text: isError ? `Error: ${text}` : text, isError });
const imResult = (text: string) => toolResult(text);
const reminderText = '回执缺失，上一轮文字仅在内部。发送文字请调用工具 im_send({"text":"…"})。';
const progressReminder = '刚才只发了进度，结果还没告诉用户。请用 im_send({"text":"…"}) 发送结果。后台任务还没完成就直接结束本轮。';
function model() {
  const requests: WireMessage[][] = [];
  const childTools: string[][] = [];
  const finishChild = Promise.withResolvers<void>();
  const gates = new Map<string, { requested: () => void; release: () => void; wait: Promise<void> }>();
  let reminderSteps: Step[] = [{ final: "" }];
  let serial = 0;
  const holdReply = (prompt: string, round = 0) => {
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    gates.set(`${round}:${prompt}`, { requested: requested.resolve, release: release.resolve, wait: release.promise });
    return { requested: requested.promise, release: release.resolve };
  };
  const respond = async (raw: string) => {
    const body = JSON.parse(raw) as { messages: WireMessage[]; model: string; tools?: { function: { name: string } }[] };
    requests.push(body.messages);
    const lastHuman = body.messages.findLastIndex(message => message.role === "user"
      && !(typeof message.content === "string" && message.content.startsWith("<system-reminder>")));
    const last = body.messages[lastHuman];
    const prompt = typeof last?.content === "string" ? last.content : last?.content?.map(block => block.text).join("") ?? "";
    const round = body.messages.slice(lastHuman + 1).filter(m => m.role === "assistant" && m.tool_calls?.length).length;
    const gate = gates.get(`${round}:${prompt}`);
    if (gate) { gate.requested(); await gate.wait; }
    const tools = body.tools?.map(tool => tool.function.name) ?? [];
    const images = Array.isArray(last?.content) && last.content.some(block => block.type === "image_url");
    const child = prompt.includes("完成假子任务");
    if (child) { childTools.push(tools); await finishChild.promise; }
    const notice = prompt.includes("Background subagent fixture-worker finished") && prompt.includes("假子任务已完成");
    const history = body.messages.some(m => m.role === "user" && typeof m.content === "string" && m.content.includes("记住星星"));
    let answer = "";
    let reasoning = "这一轮没有其他操作";
    let calls: { name: string; args: object }[] = [];
    if (prompt.startsWith("im-fixture ") || prompt.includes(reminderText) || prompt.includes(progressReminder)) {
      const steps = prompt.startsWith("im-fixture ") ? JSON.parse(prompt.slice("im-fixture ".length)) as Step[] : reminderSteps;
      const step = steps[round];
      if (step && "send" in step) calls = step.send.map(args => ({ name: "im_send", args }));
      else if (step && "checkFails" in step) calls = [{ name: "fixture_check", args: { fail: step.checkFails } }];
      else if (step && "final" in step) { answer = step.final; reasoning = ""; }
      else if (step) reasoning = step.reasoning;
    } else if (prompt === "agentmsg-empty-response") reasoning = "";
    else if (prompt === "启动后台任务") {
      if (!round) calls = [{ name: "subagent", args: { name: "fixture-worker", description: "执行后台测试任务", prompt: "完成假子任务" } }];
    } else if (child) {
      if (!round) calls = [{ name: "im_send", args: { text: "子 agent 越权消息" } }];
      else answer = "假子任务已完成";
    } else if (prompt.startsWith("ask-") && !round) {
      answer = "这是中间工具步骤";
      calls = [{ name: "fixture_send", args: { recipient: "测试收件人", apiKey: "伪造值不可展示" } }];
    } else if (notice) answer = "后台任务结果已核对";
    else if (tools.includes("im_send") && round <= Number(prompt.startsWith("ask-"))) {
      calls = [{ name: "im_send", args: { text: images ? "看到了图片"
        : prompt.startsWith("ask-") ? "审批轮结束" : prompt === "还记得吗" ? (history ? "记得星星" : "没见过星星") : `收到 ${prompt}` } }];
    }
    const id = `chatcmpl-fixture-${++serial}`;
    const chunks: string[] = [];
    const chunk = (delta: object, finish_reason: string | null) => {
      chunks.push(`data: ${q({ id, model: body.model, created: 1, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    };
    chunk({ role: "assistant" }, null);
    if (answer && (!calls.length || answer === "这是中间工具步骤")) chunk({ content: answer }, null);
    if (!answer && !calls.length && reasoning) chunk({ reasoning_content: reasoning }, null);
    if (calls.length) chunk({ tool_calls: calls.map(({ name, args }, index) => ({
      index, id: `call_${serial}_${index}`, type: "function", function: { name, arguments: q(args) },
    })) }, null);
    chunk({}, calls.length ? "tool_calls" : "stop");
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
  const releaseReplies = () => { for (const gate of gates.values()) gate.release(); };
  return { server, respond, requests, childTools, finishChild, holdReply, releaseReplies,
    replyToReminder: (...steps: Step[]) => { reminderSteps = steps; } };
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
  t.after(() => {
    fake.finishChild.resolve();
    fake.releaseReplies();
    fake.server.closeAllConnections(); fake.server.close();
  });
  const env = {
    PATH: process.env.PATH,
    HOME: directory, TMPDIR: directory, XDG_CONFIG_HOME: join(directory, "xdg"),
    DSH_HOME: home, DSH_AGENTS_HOME: join(directory, "agents"),
    PA_DATA_DIR: dataDir, DSH_TELEMETRY_DISABLED: "1",
    PA_TEST_LOCAL_AUTH: "fixture-value",
  };
  const cliRun = async (...args: string[]) => (await execute(process.execPath, [cli, ...args], { env })).stdout;
  let bootNumber = 0;

  async function boot(opts: { timeout?: number; holdLoader?: boolean; unsupportedMaxAttempts?: number; typing?: boolean;
    oldRelay?: boolean; nonIdempotent?: boolean } = {}) {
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
    typing: ${opts.typing ?? true}
${opts.oldRelay ? "    relay: { streaming: auto, streamFirstMs: 1, kinds: [schedule] }" : ""}
    delivery: { unsupportedMaxAttempts: ${opts.unsupportedMaxAttempts ?? 5} }
    approval: { timeoutMs: ${opts.timeout ?? 2400} }
- insert:
    - id: pa-imgateway-fixture
      name: ${q(fixture)}
`);
    const child = spawn(process.execPath, [...(ipcModel ? ["--import", modelIpc] : []), dsh, "--profile", "pa-imgateway-test", "--patch", patch], {
      cwd: directory, env: { ...env, ...(opts.holdLoader ? { PA_FIXTURE_HOLD_LOADER: "1" } : {}),
        ...(opts.nonIdempotent ? { PA_FIXTURE_NON_IDEMPOTENT: "1" } : {}) }, stdio: ["ignore", "pipe", "pipe", "ipc"],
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
    if (expectReply) {
      await app.find(`收到 ${text}`);
      await app.wait(async () => (await app.stats()).turnEnds.length > 0, "配对后首轮未结束");
    }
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

type App = Awaited<ReturnType<Awaited<ReturnType<typeof environment>>["boot"]>>;

async function nextTurnEnd(app: App, before: Stats) {
  const after = await app.wait(async () => {
    const stats = await app.stats();
    return stats.turnEnds.length > before.turnEnds.length && stats;
  }, "等待 DSH 轮结束");
  assert.equal(after.turns, before.turns + 1);
  assert.equal(after.turnEnds.length, before.turnEnds.length + 1);
  assert.equal(after.reminders.length, before.reminders.length);
  return after;
}

async function remindedTurns(app: App, before: Stats) {
  const after = await app.wait(async () => {
    const stats = await app.stats();
    return stats.turnEnds.length >= before.turnEnds.length + 2 && stats;
  }, "等待正常轮和提醒轮结束");
  assert.equal(after.turns, before.turns + 2);
  assert.equal(after.turnEnds.length, before.turnEnds.length + 2);
  assert.equal(after.turnEnds.at(-2)?.kind, "completed");
  assert.equal(after.reminders.length, before.reminders.length + 1);
  return after;
}

test("旧 relay 配置可以启动，提醒轮仍只写正文时不会再补一轮", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot({ oldRelay: true, typing: false });
  await env.pair(app);
  const before = await app.stats();
  const sent = await app.sent();
  env.fake.replyToReminder({ final: "提醒轮仍只写正文" });
  await app.cmd("say", plain("用户没有收到的正文"));
  const after = await remindedTurns(app, before);
  assert.deepEqual(after.assistantEvents.slice(before.assistantEvents.length), ["用户没有收到的正文", "提醒轮仍只写正文"]);
  assert.equal(after.turnEnds.at(-1)?.kind, "completed");
  assert.deepEqual(await app.sent(), sent);
  assert.deepEqual(await app.edits(), []);
  assert.deepEqual((await app.stats()).typings, []);
});

test("网页与群聊漏发后补一轮，im_send 沿用原路由和群聊引用", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  for (const web of [true, false]) {
    const before = await app.stats();
    const baseline = (await app.sent()).length;
    const text = web ? "网页补发" : "群聊补发";
    env.fake.replyToReminder(send({ text }));
    const replyTo = web
      ? await app.cmd<undefined>("web-say", plain(text))
      : await app.cmd<string>("say-in", { conversation: "missed-group", group: true, text: plain(text) });
    const after = await remindedTurns(app, before);
    assert.deepEqual(after.reminders.at(-1), { text: reminderText, web, ...(replyTo ? { replyTo } : {}) });
    assert.deepEqual(after.toolResults.slice(before.toolResults.length), [imResult(web ? "已显示在网页" : "已送达（feishu）")]);
    const sent = (await app.sent()).slice(baseline).map(({ message }) => [message.text, message.conversation, message.replyTo]);
    assert.deepEqual(sent, web ? [] : [[text, "missed-group", replyTo?.split(":").at(-1)]]);
  }
});

test("开场话照常送达，漏了结果补一轮，发过结果就不再提醒", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const opener = { text: "我先翻翻日历", progress: true };
  const say = async (steps: Step[]) => {
    const before = await app.stats();
    const baseline = (await app.sent()).length;
    const replyTo = await app.cmd<string>("say-in", { conversation: "progress-group", group: true, text: plan(...steps) });
    return { before, baseline, replyTo };
  };
  const texts = async (baseline: number) => (await app.sent()).slice(baseline).map(({ message }) => message.text);

  env.fake.replyToReminder(send({ text: "明早九点到" }));
  const missed = await say([send(opener), { checkFails: false }, { final: "查完了" }]);
  const reminded = await remindedTurns(app, missed.before);
  assert.deepEqual(reminded.reminders.at(-1), { text: progressReminder, web: false, replyTo: missed.replyTo });
  assert.deepEqual(await texts(missed.baseline), [opener.text, "明早九点到"]);

  const complete = await say([send(opener), { checkFails: false }, send({ text: "九点半到" }), { final: "已答复" }]);
  const after = await nextTurnEnd(app, complete.before);
  assert.equal(after.turnEnds.at(-1)?.kind, "completed");
  await delay(200);
  assert.equal((await app.stats()).reminders.length, complete.before.reminders.length);
  assert.deepEqual(await texts(complete.baseline), [opener.text, "九点半到"]);
});

test("提醒轮空回复不补也不发通道失败提示", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const before = await app.stats();
  const baseline = (await app.sent()).length;
  const replyTo = await app.cmd<string>("say-in", { conversation: "silent-group", group: true, text: plain("提醒后不需要补发") });
  const after = await remindedTurns(app, before);
  assert.deepEqual(after.reminders.at(-1), { text: reminderText, web: false, replyTo });
  assert.equal(after.turnEnds.at(-1)?.code, "EMPTY_RESPONSE");
  assert.equal((await app.sent()).length, baseline);
});

test("用户网页插话后只写正文时，先前成功的 im_send 不阻止提醒", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const before = await app.stats();
  const baseline = (await app.sent()).length;
  const first = plan(send({ text: "插话前已经回复" }));
  const gate = env.fake.holdReply(first, 1);
  const replyTo = await app.cmd<string>("say-in", { conversation: "interrupt-group", group: true, text: first });
  await gate.requested;
  await app.find("插话前已经回复");
  await app.cmd("web-steer", plain("插话后只写正文"));
  env.fake.replyToReminder(send({ text: "回复网页插话" }));
  gate.release();
  const after = await remindedTurns(app, before);
  assert.deepEqual(after.reminders.at(-1), { text: reminderText, replyTo, web: true });
  assert.deepEqual(after.toolResults.slice(before.toolResults.length), [imResult("已送达（feishu）"), imResult("已显示在网页")]);
  assert.deepEqual((await app.sent()).slice(baseline).map(({ message }) => message.text), ["插话前已经回复"]);
});

test("正常轮只有推理或调完其他工具后空回复，都不补提醒", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const before = await app.stats();
  const baseline = (await app.sent()).length;
  await app.cmd("web-say", reasoningOnly);
  const reasoning = await nextTurnEnd(app, before);
  assert.equal(reasoning.turnEnds.at(-1)?.kind, "completed");
  assert.deepEqual(reasoning.assistantEvents.slice(before.assistantEvents.length), [""]);
  await app.cmd("web-say", plan({ checkFails: false }, { final: "" }));
  const empty = await nextTurnEnd(app, reasoning);
  assert.equal(empty.turnEnds.at(-1)?.code, "EMPTY_RESPONSE");
  assert.deepEqual(empty.toolResults.slice(reasoning.toolResults.length), [toolResult("检查完成")]);
  assert.equal((await app.sent()).length, baseline);
});

test("两种语音来源只写正文都不补提醒", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const before = await app.stats();
  const baseline = (await app.sent()).length;
  await app.cmd("explicit-say", { id: "voice-fixture", channel: "voice", conversation: "voice", text: plain("语音通道路由") });
  const channel = await nextTurnEnd(app, before);
  assert.equal(channel.assistantEvents.at(-1), "语音通道路由");
  await app.cmd("voice-say", plain("语音消息 ID 路由"));
  const voice = await nextTurnEnd(app, channel);
  assert.equal(voice.assistantEvents.at(-1), "语音消息 ID 路由");
  assert.equal((await app.sent()).length, baseline);
});

test("im_send 失败后只写正文时补提醒，保留失败工具文字", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const before = await app.stats();
  const baseline = (await app.sent()).length;
  await app.cmd("web-say", plan(send({ text: " " }), { final: "工具失败后直接写正文" }));
  const after = await remindedTurns(app, before);
  assert.equal(after.turnEnds.at(-1)?.code, "EMPTY_RESPONSE");
  assert.deepEqual(after.toolResults.slice(before.toolResults.length), [toolResult("失败：正文不能为空", true)]);
  assert.equal((await app.sent()).length, baseline);
});

test("im_send 结果不明也返回结束提示，正文不会触发补发提醒", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot({ nonIdempotent: true });
  await env.pair(app);
  const before = await app.stats();
  const baseline = (await app.sent()).length;
  await app.cmd("fail-next", "timeout");
  await app.cmd("say", plan(send({ text: "可能已经送达" }), { final: "只用于验证不重复提醒" }));
  const after = await nextTurnEnd(app, before);
  assert.deepEqual(after.toolResults.slice(before.toolResults.length), [imResult("发送结果不明，等待核对")]);
  assert.equal((await app.sent()).length, baseline);
});

test("im_send 同批与跨步依次发送，群聊每条引用来信", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const before = await app.stats();
  const input = plan(send({ text: "  第一句  " }, { text: "第二句" }), send({ text: "第三句" }), { final: "网页收尾" });
  const id = await app.cmd<string>("say-in", { text: input, conversation: "multi-group", group: true });
  const after = await nextTurnEnd(app, before);
  const messages = (await app.sent()).map(item => item.message).filter(m => m.conversation === "multi-group");
  assert.deepEqual(messages.map(m => [m.text, m.replyTo, m.partial]),
    ["第一句", "第二句", "第三句"].map(text => [text, id.split(":").at(-1), undefined]));
  assert.equal(new Set(messages.map(m => m.key)).size, 3);
  assert.deepEqual(after.toolResults.slice(before.toolResults.length), Array(3).fill(imResult("已送达（feishu）")));
  assert.equal(after.assistantEvents.at(-1), "网页收尾");
});

test("同轮两条 IM 来信回复最后一条，typing 随会话起止", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  await app.cmd("agentmsg", true);
  const before = await app.stats();
  const first = plain("网页的首段");
  const gate = env.fake.holdReply(first);
  for (const [text, conversation] of [[first, "alpha"], [plan(send({ text: "回给最后一条 IM" })), "beta"]]) {
    const id = await app.cmd<string>("say-in", { text, conversation, group: true });
    await app.wait(async () => (await app.stats()).received.some(m => m.id === id), "通道消息尚未存到入站记录");
    await app.cmd("explicit-say", { text, id, channel: "feishu", conversation });
    if (conversation === "alpha") {
      await gate.requested;
      await app.wait(async () => (await app.stats()).typings.filter(item => item === "alpha").length === 2, "没有持续显示正在输入");
    }
  }
  gate.release();
  const after = await nextTurnEnd(app, before);
  const reply = (await app.find("回给最后一条 IM")).message;
  assert.equal(reply.conversation, "beta");
  assert.equal(reply.replyTo, after.received.at(-1)?.id.split(":").at(-1));
  assert.deepEqual(after.typings.slice(before.typings.length), ["alpha", "alpha", "beta"]);
  await delay(5100);
  assert.deepEqual((await app.stats()).typings, after.typings);
});

test("网页轮默认只显示在网页，指定通道或会话才发 IM", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const paired = await app.stats();
  await app.cmd("say-in", { conversation: "web-target", group: true, text: reasoningOnly });
  const before = await nextTurnEnd(app, paired);
  const baseline = (await app.sent()).length;
  await app.cmd("web-say", plan(send({ text: "网页气泡" })));
  const web = await nextTurnEnd(app, before);
  assert.deepEqual(web.toolResults.slice(before.toolResults.length), [imResult("已显示在网页")]);
  assert.equal((await app.sent()).length, baseline);

  await app.cmd("web-say", plan(send({ text: "发到飞书私聊", to: "feishu" }, { text: "发到飞书群", to: "feishu:web-target" })));
  const sent = await nextTurnEnd(app, web);
  assert.deepEqual(sent.toolResults.slice(web.toolResults.length), Array(2).fill(imResult("已送达（feishu）")));
  assert.deepEqual((await app.sent()).slice(baseline).map(({ message }) => [message.text, message.conversation, message.replyTo]), [
    ["发到飞书私聊", "dm", undefined], ["发到飞书群", "web-target", undefined],
  ]);
  const store = new Store(join(env.dataDir, "pa-imgateway", "gateway"));
  t.after(() => store.close());
  assert.equal(store.get("SELECT 1 FROM outbox WHERE json_extract(payload,'$.text')=?", "网页气泡"), undefined);
});

test("同轮网页和 IM 插话按最后一条用户消息路由，失败提示仍回原 IM", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  await app.cmd("agentmsg", "steer");
  const before = await app.stats();
  const webFirst = plain("网页先来");
  const webGate = env.fake.holdReply(webFirst);
  await app.cmd("web-say", webFirst);
  await webGate.requested;
  const group = { conversation: "steer-group", group: true };
  const imId = await app.cmd<string>("say-in", { ...group, text: plan(send({ text: "回复 IM 插话" })) });
  await app.wait(async () => (await app.stats()).received.some(m => m.id === imId), "IM 插话还没进总线");
  webGate.release();
  const im = await nextTurnEnd(app, before);
  assert.deepEqual(im.toolResults.slice(before.toolResults.length), [imResult("已送达（feishu）")]);
  const { message } = await app.find("回复 IM 插话");
  assert.deepEqual([message.conversation, message.replyTo], [group.conversation, imId.split(":").at(-1)]);

  await app.cmd("agentmsg", false);
  const baseline = (await app.sent()).length;
  for (const [index, input] of [plan(send({ text: "回复网页插话" })), plain("")].entries()) {
    const previous = await app.stats();
    const imFirst = plain(`IM 先来 ${index}`);
    const imGate = env.fake.holdReply(imFirst);
    const firstId = await app.cmd<string>("say-in", { ...group, text: imFirst });
    await imGate.requested;
    await app.cmd("web-steer", input);
    imGate.release();
    const after = await nextTurnEnd(app, previous);
    if (index === 0) {
      assert.deepEqual(after.toolResults.slice(previous.toolResults.length), [imResult("已显示在网页")]);
      assert.equal((await app.sent()).length, baseline);
    } else {
      assert.equal(after.turnEnds.at(-1)?.code, "EMPTY_RESPONSE");
      const failure = (await app.find("刚才出了点岔子")).message;
      assert.deepEqual([failure.conversation, failure.replyTo], [group.conversation, firstId.split(":").at(-1)]);
    }
  }
});

test("子 agent 看不到也无法执行 im_send，完成通知唤醒主 PA 到私聊发送", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const before = await app.stats();
  const baseline = (await app.sent()).length;
  await app.cmd("say", "启动后台任务");
  const launched = await nextTurnEnd(app, before);
  assert.equal(launched.turnEnds.at(-1)?.kind, "completed");
  assert.equal(launched.assistantEvents.at(-1), "");
  assert.equal((await app.sent()).length, baseline);
  env.fake.replyToReminder(send({ text: "后台任务结果已核对" }));
  env.fake.finishChild.resolve();
  const after = await remindedTurns(app, launched);
  assert.deepEqual(after.reminders.at(-1), { text: reminderText });
  assert.equal(after.assistantEvents[launched.assistantEvents.length], "后台任务结果已核对");
  assert(env.fake.childTools.length > 0);
  assert(env.fake.childTools.every(tools => !tools.includes("im_send")));
  assert.deepEqual((await app.sent()).slice(baseline).map(({ message }) => [message.conversation, message.text]),
    [["dm", "后台任务结果已核对"]]);
});

test("im_send 显式通道和会话省略引用，校验目标、正文和本机文件", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const paired = await app.stats();
  await app.cmd("say-in", { text: reasoningOnly, conversation: "destination", group: true });
  const before = await nextTurnEnd(app, paired);
  const workspace = join(env.dataDir, "workspace");
  await Promise.all(["image.PNG", "voice.mp3", "notes.txt"].map(file => writeFile(join(workspace, file), "fixture")));
  const baseline = (await app.sent()).length;
  const input = plan(send(
    { text: "通道私聊", to: "feishu" },
    { text: "指定会话", to: "destination" },
    { text: "带通道的会话", to: "feishu:destination" },
    { text: "错误目标不可发", to: "unknown-room" },
    { text: " \t " },
    { text: "合法文件", files: ["image.PNG", "voice.mp3", join(workspace, "notes.txt")] },
    { text: "缺文件不可发", files: ["notes.txt", "missing.bin"] },
    { text: "目录不可发", files: ["."] },
  ));
  const id = await app.cmd<string>("say-in", { text: input, conversation: "origin", group: true });
  const after = await nextTurnEnd(app, before);
  const messages = (await app.sent()).slice(baseline).map(item => item.message);
  assert.deepEqual(messages.map(m => [m.text, m.conversation, m.replyTo]), [
    ["通道私聊", "dm", undefined], ["指定会话", "destination", undefined], ["带通道的会话", "destination", undefined],
    ["合法文件", "origin", id.split(":").at(-1)],
  ]);
  assert.deepEqual(messages.at(-1)?.attachments?.map(a => [a.name, a.kind, a.mime]), [
    ["image.PNG", "image", "image/png"], ["voice.mp3", "file", "audio/mpeg"], ["notes.txt", "file", "text/plain"],
  ]);
  const results = after.toolResults.slice(before.toolResults.length);
  assert.deepEqual(results.map(result => result.isError), [false, false, false, true, true, false, true, true]);
  assert.match(results[3].text, /找不到目标 unknown-room.*可用通道 feishu.*feishu:destination/);
  assert.deepEqual(results[4], toolResult("失败：正文不能为空", true));
  assert.match(results[6].text, /missing\.bin 不存在或不是普通文件/);
  assert.match(results[7].text, /不是普通文件/);
  assert.match(await env.cliRun("unbind", "feishu", "bot", "owner"), /解除绑定/);
  await app.cmd("explicit-say", { id, channel: "feishu", conversation: "origin",
    text: plan(send({ text: "未绑定显示网页" }, { text: "未绑定不能发送", to: "feishu" })) });
  assert.deepEqual((await nextTurnEnd(app, after)).toolResults.slice(after.toolResults.length), [
    imResult("已显示在网页"), toolResult("失败：还没有绑定任何通道", true),
  ]);
  assert.equal((await app.sent()).length, baseline + 4);
  const store = new Store(join(env.dataDir, "pa-imgateway", "gateway"));
  t.after(() => store.close());
  assert.equal(store.get("SELECT 1 FROM outbox WHERE json_extract(payload,'$.text') IN (?,?)", "未绑定显示网页", "未绑定不能发送"), undefined);
});

test("im_send 仅将 JPEG、PNG、GIF、WebP 发成图片，MP3 和 SVG 发成文件", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const files = ["a.jpg", "b.png", "c.gif", "d.webp", "e.mp3", "f.svg"];
  await Promise.all(files.map(file => writeFile(join(env.dataDir, "workspace", file), "fixture")));
  await app.cmd("say", plan(send({ text: "检查附件类型", files })));
  const { attachments } = (await app.find("检查附件类型")).message;
  assert.deepEqual(attachments?.map(({ name, kind, mime }) => [name, kind, mime]), [
    ["a.jpg", "image", "image/jpeg"], ["b.png", "image", "image/png"], ["c.gif", "image", "image/gif"],
    ["d.webp", "image", "image/webp"], ["e.mp3", "file", "audio/mpeg"], ["f.svg", "file", "image/svg+xml"],
  ]);
});

test("无总线时 im_send 的选项作为主会话来信，回复引用原按钮消息", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const before = await app.stats();
  await app.cmd("say-in", { text: plan(send({ text: "任选其一", options: ["确认", "稍后"], topic: "choice" })),
    conversation: "options-group", group: true });
  const asked = await nextTurnEnd(app, before);
  const card = await app.find("任选其一");
  assert.equal(card.message.topic, "choice");
  assert.deepEqual(card.message.buttons?.map(button => button.label), ["确认", "稍后"]);
  await app.cmd("click", { id: card.messageId, button: card.message.buttons[0].id });
  await nextTurnEnd(app, asked);
  const reply = (await app.find("收到 [点了按钮] 确认")).message;
  assert.equal(reply.conversation, "options-group");
  assert.equal(reply.replyTo, card.messageId);
});

test("im_send 使用总线返回的 key、按钮、话题，按同 key 去重并透传错误", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  await app.cmd("agentmsg", "im-send");
  const before = await app.stats();
  const baseline = (await app.sent()).length;
  const input = plan(send(
    { text: "请记录", topic: "输入话题", options: ["输入按钮"] }, { text: "再送同键" }, { text: "总线先记过" },
    { text: "总线拒绝" }, { text: "总线抛错" }, { text: "文件校验先于总线", files: ["missing.bin"] },
  ));
  const id = await app.cmd<string>("say-in", { text: input, conversation: "bus-group", group: true });
  const after = await nextTurnEnd(app, before);
  assert.deepEqual(after.imCalls, [
    { session: "pa-main", text: "请记录", topic: "输入话题", options: ["输入按钮"] },
    ...["再送同键", "总线先记过", "总线拒绝", "总线抛错"].map(text => ({ session: "pa-main", text })),
  ]);
  const messages = (await app.sent()).slice(baseline).map(item => item.message);
  assert.deepEqual(messages.map(m => [m.key, m.text, m.topic, m.conversation, m.replyTo]), [
    ["bus:record", "请记录", "bus-topic", "bus-group", id.split(":").at(-1)],
    ["bus:preexisting", "总线先记过", undefined, "bus-group", id.split(":").at(-1)],
  ]);
  assert.deepEqual(messages[0].buttons?.map(button => button.label), ["总线确认"]);
  assert.deepEqual(after.toolResults.slice(before.toolResults.length), [
    ...Array(3).fill(imResult("已送达（feishu）")), toolResult("话题已关闭", true),
    toolResult("失败：无法记录或发送 IM 消息", true), toolResult("失败：missing.bin 不存在或不是普通文件", true),
  ]);
});

test("网页回复校验附件并向总线登记一次，重启也不投递 IM", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  const id = await env.pair(app);
  await app.cmd("agentmsg", "im-send");
  const before = await app.stats();
  const baseline = (await app.sent()).length;
  await writeFile(join(env.dataDir, "workspace", "web-notes.txt"), "fixture");
  await app.cmd("web-say", plan(send({ text: "只记网页回复", options: ["确认"], topic: "网页话题", files: ["web-notes.txt"] })));
  const web = await nextTurnEnd(app, before);
  assert.deepEqual(web.toolResults.slice(before.toolResults.length), [imResult("已显示在网页")]);
  assert.deepEqual(web.imCalls, [{ session: "pa-main", text: "只记网页回复", options: ["确认"], topic: "网页话题" }]);

  await app.cmd("web-say", plan(send({ text: "缺文件不能登记", files: ["missing.bin"] }, { text: "总线拒绝" }, { text: "总线抛错" })));
  const failed = await nextTurnEnd(app, web);
  assert.deepEqual(failed.toolResults.slice(web.toolResults.length), [toolResult("失败：missing.bin 不存在或不是普通文件", true),
    toolResult("话题已关闭", true), toolResult("失败：无法记录或发送 IM 消息", true)]);
  assert.deepEqual(failed.imCalls.slice(web.imCalls.length).map(call => call.text), ["总线拒绝", "总线抛错"]);
  assert.equal((await app.sent()).length, baseline);
  const store = new Store(join(env.dataDir, "pa-imgateway", "gateway"));
  t.after(() => store.close());
  assert.equal(store.get("SELECT 1 FROM outbox WHERE key='bus:record'"), undefined);
  assert.deepEqual(await app.stop(), [0, null]);

  const restarted = await env.boot();
  const initial = await restarted.stats();
  await restarted.cmd("say", reasoningOnly);
  const ready = await nextTurnEnd(restarted, initial);
  assert.deepEqual(await restarted.sent(), []);
  await restarted.cmd("agentmsg", "im-send");
  assert.match(await env.cliRun("unbind", "feishu", "bot", "owner"), /解除绑定/);
  await restarted.cmd("explicit-say", { id, channel: "feishu", conversation: "dm", text: plan(send({ text: "未绑定仍登记" })) });
  const unbound = await nextTurnEnd(restarted, ready);
  assert.deepEqual(unbound.toolResults.slice(ready.toolResults.length), [imResult("已显示在网页")]);
  assert.deepEqual(unbound.imCalls, [{ session: "pa-main", text: "未绑定仍登记" }]);
  assert.equal(store.get("SELECT 1 FROM outbox WHERE key='bus:record'"), undefined);
  assert.deepEqual(await restarted.sent(), []);
});

test("EMPTY_RESPONSE 由最后一个成功工具决定是否提示原群，失败工具不改变状态", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  const acknowledged = send({ text: "我去查" });
  const rejected = send({ text: " " });
  const delivered = imResult("已送达（feishu）");
  const invalid = toolResult("失败：正文不能为空", true);
  const cases: { steps: Step[]; results: Stats["toolResults"]; notice: boolean }[] = [
    { steps: [acknowledged], results: [delivered], notice: false },
    { steps: [acknowledged, { checkFails: false }], results: [delivered, toolResult("检查完成")], notice: true },
    { steps: [rejected], results: [invalid], notice: true },
    { steps: [acknowledged, { checkFails: true }], results: [delivered, toolResult("检查失败", true)], notice: false },
    { steps: [acknowledged, rejected], results: [delivered, invalid], notice: false },
  ];
  for (const [index, { steps, results, notice }] of cases.entries()) {
    const before = await app.stats();
    const conversation = `failure-group-${index}`;
    const id = await app.cmd<string>("say-in", { conversation, group: true, text: plan(...steps, { final: "" }) });
    const after = await nextTurnEnd(app, before);
    assert.equal(after.turnEnds.at(-1)?.code, "EMPTY_RESPONSE");
    assert.deepEqual(after.toolResults.slice(before.toolResults.length), results);
    const failureKey = `im-failure:pa-main:${(after.turnEnds.at(-1) ?? assert.fail("Expected after.turnEnds.at")).turn}`;
    if (notice) await app.wait(async () => (await app.sent()).some(item => item.message.key === failureKey), "原群没有收到失败提示");
    const failures = (await app.sent()).filter(item => item.message.key === failureKey).map(({ message }) => [
      message.conversation, message.replyTo, message.text,
    ]);
    assert.deepEqual(failures, notice ? [[conversation, id.split(":").at(-1), "刚才出了点岔子，没弄成。你再说一遍我重试？"]] : []);
  }
});

test("im_send 断线时报告排队，重连与 SIGKILL 重启分别补发一次", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  for (const text of ["重连时补发", "重启时补发"]) {
    const before = await app.stats();
    const input = plan(send({ text }));
    const gate = env.fake.holdReply(input);
    await app.cmd("say", input);
    await gate.requested;
    await app.cmd("disconnect");
    gate.release();
    const queued = await nextTurnEnd(app, before);
    assert.deepEqual(queued.toolResults.at(-1), imResult("排队中，网关将自动补发"));
    assert(!(await app.sent()).some(item => item.message.text === text));
    if (text === "重连时补发") {
      await app.cmd("reconnect");
      await app.find(text);
      assert.equal((await app.sent()).filter(item => item.message.text === text).length, 1);
    }
  }
  assert.deepEqual(await app.stop("SIGKILL"), [null, "SIGKILL"]);
  const restarted = await env.boot();
  await restarted.find("重启时补发");
  assert.deepEqual((await restarted.sent()).map(item => item.message.text), ["重启时补发"]);
  assert.deepEqual(await restarted.stop(), [0, null]);
  const again = await env.boot();
  const beforeAgain = await again.stats();
  await again.cmd("say", reasoningOnly);
  await nextTurnEnd(again, beforeAgain);
  assert.deepEqual(await again.sent(), []);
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
  assert.deepEqual(state.recipient, { id: "pa-imgateway", priority: 0 });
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
  await app.cmd("click", { id: card.messageId, button: (card.message.buttons ?? assert.fail("Expected card.message.buttons"))[0].id });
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
  assert(!store.get("SELECT 1 FROM outbox WHERE key=?", `im-failure:pa-main:${failed.turn}`));
  assert(!(await app.sent()).some(item => item.message.text.includes("刚才出了点岔子")));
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
    if (index < 2) await app.cmd("click", { id: card.messageId, button: (card.message.buttons ?? assert.fail("Expected card.message.buttons"))[index].id });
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
  assert.equal((env.fake.requests.at(-1) ?? assert.fail("Expected env.fake.requests.at")).filter(message => message.role === "user" && message.content === "记住星星").length, 1);
  assert.deepEqual(await app.stop(), [0, null]);
});

test("子 agent 的工具 ask 也交给通道，回复继续留在子会话", { timeout: 25_000 }, async t => {
  const env = await environment(t);
  const app = await env.boot();
  await env.pair(app);
  await app.cmd("subagent");
  const card = await app.card();
  await app.cmd("click", { id: card.messageId, button: (card.message.buttons ?? assert.fail("Expected card.message.buttons"))[0].id });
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
  const before = await app.stats();
  await app.cmd("fail-next", "unsupported");
  await app.cmd("say", plan(send({ text: "通道拒绝的工具消息" })));
  assert.deepEqual((await nextTurnEnd(app, before)).toolResults.at(-1), toolResult("失败：通道不支持这条消息", true));
  assert.deepEqual(await app.stop(), [0, null]);
});

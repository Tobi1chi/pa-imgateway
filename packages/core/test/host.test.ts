import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { FakeAdapter, FakePlatform } from "../../conformance/src/fake.ts";
import {
  createChannelHost, fakeTranscriber, splitMarkdown, toContentParts, type ChannelAdapter, type ChannelHostOptions,
  type Attachment, type ChannelHost, type ChannelSink, type OutboundMessage, type PaAgentmsg, type UserMessage, type InboundAction, type SendResult,
} from "../src/index.ts";
import { enqueue, Store } from "../src/store.ts";

async function setup(t: TestContext, config: Partial<ChannelHostOptions> = {}, initial = 1000) {
  const dataDir = config.dataDir ?? await mkdtemp(join(tmpdir(), "pa-host-test-"));
  const messages: UserMessage[] = [];
  let time = initial;
  const host = createChannelHost({ dataDir, now: () => time, main: { async followup(m) { messages.push(m); } }, ...config });
  t.after(() => host.stop());
  const channel = (id: ChannelAdapter["id"] = "feishu", overrides: Partial<ChannelAdapter["capabilities"]> = {}) => {
    const platform = new FakePlatform(join(dataDir, "fake", id), id);
    const adapter = new FakeAdapter(platform, overrides);
    const unregister = host.register(adapter);
    return { adapter, platform, unregister };
  };
  const bind = async (p: FakePlatform, options = {}) => {
    await p.injectText("第一次来", options);
    await host.drain();
    const pair = host.pairing.list().find(pair => pair.channel === p.id)!;
    assert(pair);
    assert(host.pairing.confirm(pair.code).ok);
    await host.drain();
  };
  return { dataDir, host, messages, channel, bind, advance(ms: number) { time += ms; }, time: () => time };
}

function agentmsg(methods: Partial<PaAgentmsg>): PaAgentmsg {
  const accept = async () => ({ accepted: true, duplicate: false });
  return { publish: accept, userAction: accept, userMessage: accept, setUserRecipient: () => () => {}, ...methods };
}

test("配对冷却、群聊过滤、跨进程确认及暂存消息只投一次", async t => {
  const { host, channel, dataDir, messages, time } = await setup(t);
  const { platform } = channel();
  await platform.injectGroupText("陌生人 @", { mentionedBot: true });
  await platform.injectText("先发");
  const latest = await platform.injectText("最后一条");
  await platform.redeliver(latest);
  await host.drain();
  assert.equal(messages.length, 0);
  assert.equal(platform.sent().length, 1);
  const pair = host.pairing.list()[0];
  assert.match(pair.code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);
  execFileSync(process.execPath, ["--input-type=module", "-e",
    `import {Store} from ${JSON.stringify(new URL("../src/store.ts", import.meta.url))}; const db=new Store(process.argv[1]); if(!db.confirm(process.argv[2],Number(process.argv[3])).ok) process.exitCode=1; db.close();`,
    dataDir, pair.code, String(time())]);
  await host.drain();
  assert.equal(platform.sent().filter(m => m.message.text.includes("绑好了")).length, 1);
  assert.deepEqual(messages.map(m => m.id), [latest]);
  await platform.injectGroupText("主人未 @");
  const mentioned = await platform.injectGroupText("主人 @", { mentionedBot: true });
  await platform.injectText("另一人", { senderId: "other" });
  await host.drain();
  assert.deepEqual(messages.map(m => m.id), [latest, mentioned]);
  assert.equal(host.pairing.list().length, 1);
  assert.equal(host.status()[0].bound, true);
  assert(host.pairing.unbind("feishu", "bot", "owner"));
  assert.equal(host.status()[0].bound, false);
});

test("过期码不能确认，重新私聊生成新码", async t => {
  const { host, channel, advance } = await setup(t, { config: { pairing: { ttlMs: 10 } } });
  const { platform } = channel();
  await platform.injectText("第一次");
  const code = host.pairing.list()[0].code;
  advance(10);
  await host.drain();
  assert.deepEqual(host.pairing.confirm(code), { ok: false, reason: "expired" });
  await platform.injectText("再次配对");
  assert.notEqual(host.pairing.list()[0].code, code);
});

test("owner 投递按会话排序，agentmsg 报错后保持同一投递端", async t => {
  let service: PaAgentmsg | undefined;
  const ids: string[] = [];
  const { host, channel, bind, messages, advance } = await setup(t, {
    agentmsg: () => service, config: { delivery: { retryBaseMs: 10 } },
  });
  const { platform } = channel();
  await bind(platform);
  service = agentmsg({ async userMessage(m) {
    ids.push(m.id);
    if (ids.length === 1) throw new Error("模拟服务故障");
    return { accepted: false, duplicate: true };
  } });
  const first = await platform.injectText("先发");
  const second = await platform.injectText("后发");
  await host.drain();
  assert.deepEqual(ids, [first]);
  const previous = service;
  service = undefined;
  advance(10);
  await host.drain();
  assert.equal(messages.length, 1);
  service = previous;
  advance(20);
  await host.drain();
  assert.deepEqual(ids, [first, first, second]);
});

test("文件先落盘，语音转写后保留附件，模型内容可降级", async t => {
  const { host, channel, bind, messages, dataDir } = await setup(t, { transcriber: () => fakeTranscriber("语音内容") });
  const { platform } = channel();
  await bind(platform);
  await platform.injectVoice();
  await platform.injectImage();
  await platform.injectFile();
  await host.drain();
  assert.equal(messages[1].text, "语音内容");
  assert.equal(messages[1].attachments[0].transcript, "语音内容");
  const attachments = messages.flatMap(m => m.attachments);
  assert(attachments.every(a => a.path.startsWith(join(dataDir, "attachments")) && existsSync(a.path)));
  const parts = await toContentParts(attachments, { async saveImage() { return { type: "image", attachment: "fake" }; } });
  assert.deepEqual(parts[1], { type: "image", attachment: "fake" });
  assert.match((await toContentParts([attachments[1]]))[0].text, /图片，文件在/);
  assert.match((await toContentParts([attachments[2]]))[0].text, /application\/pdf/);
});

test("缺失或无法复制的附件降级成说明，可复制的附件和去重照常", async t => {
  const { dataDir, host, bind, messages } = await setup(t);
  let sink: ChannelSink | undefined;
  const other = new FakeAdapter(new FakePlatform(tmpdir(), "telegram"));
  const start = other.start.bind(other);
  other.start = async next => { sink = next; await start(next); };
  host.register(other);
  await bind(other.platform);
  const original = join(dataDir, "可读附件.txt");
  await writeFile(original, "fixture");
  const m = { id: "telegram:bot:test", channel: "telegram", account: "bot", conversation: "dm",
    sender: { id: "owner" }, isGroup: false, at: new Date().toISOString(), text: "恢复", attachments: [
      { kind: "file" as const, path: "/nonexistent/test-file", mime: "application/pdf" },
      { kind: "file" as const, path: dataDir, mime: "application/pdf" },
      { kind: "file" as const, path: original, mime: "text/plain" },
    ] };
  await sink!.message(m);
  await sink!.message({ ...m, attachments: [] });
  await host.drain();
  assert.equal(messages.at(-1)?.id, m.id);
  assert.match(messages.at(-1)!.text, /2 个附件我没收到/);
  assert.equal(messages.at(-1)?.attachments.length, 1);
  assert.equal((await readdir(join(dataDir, "attachments"))).length, 1);
  assert.equal(messages.filter(message => message.id === m.id).length, 1);
});

test("无绑定先排队，绑定后补发，已送达的 key 保持幂等", async t => {
  const { host, channel, bind } = await setup(t);
  const { platform } = channel();
  const delivery = { key: "once", text: "等到绑定", urgent: false };
  assert.deepEqual(await host.deliver(delivery), { delivered: false, reason: "queued" });
  await bind(platform);
  assert.deepEqual(await host.deliver(delivery), { delivered: true, channel: "feishu" });
  assert.equal(platform.sent().filter(x => x.message.key === "once").length, 1);
});

test("preferred、最近使用、窗口和失败切换", async t => {
  const { host, advance, channel, bind } = await setup(t);
  const f = channel("feishu");
  const w = channel("weixin", { proactive: { mode: "window", windowHours: 0.001 } });
  await bind(f.platform);
  await bind(w.platform);
  const send = (key: string, preferChannel?: string) => host.deliver({ key, text: key, urgent: false, preferChannel });
  assert.equal((await send("most-recent")).channel, "weixin");
  assert.equal((await send("preferred", "feishu")).channel, "feishu");
  f.platform.failNext("network");
  assert.equal((await send("fallback", "feishu")).channel, "weixin");
  advance(3601);
  assert.equal((await send("window", "weixin")).channel, "feishu");
  await w.platform.injectText("打开窗口");
  await host.drain();
  assert.equal((await send("opened", "weixin")).channel, "weixin");
});

test("rate limit 短等重试、urgent 直接切换，重连唤醒普通队列", async t => {
  const { host, advance, channel, bind } = await setup(t);
  const f = channel("feishu");
  const w = channel("weixin");
  await bind(w.platform);
  await bind(f.platform);
  const send = (key: string, urgent = false) => host.deliver({ key, text: key, urgent, preferChannel: "feishu" });
  f.platform.failNext("rate-limited");
  assert.equal((await send("short")).reason, "queued");
  advance(25);
  await host.drain();
  assert.equal((await send("short")).channel, "feishu");
  f.platform.failNext("rate-limited");
  assert.equal((await send("urgent", true)).channel, "weixin");
  f.platform.disconnect();
  w.platform.disconnect();
  assert.equal((await send("reconnect")).reason, "queued");
  await f.platform.reconnect();
  await host.drain();
  assert.equal((await send("reconnect")).channel, "feishu");
});

test("unknown 默认保留 uncertain，CLI 重试后只送达一次；幂等通道按原 key 重试", async t => {
  const { host, advance, channel, bind, dataDir } = await setup(t, { config: { delivery: { retryBaseMs: 10 } } });
  const f = channel("feishu", { idempotentSend: false });
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  const send = (key: string, preferChannel: string) => host.deliver({ key, text: key, urgent: false, preferChannel });
  f.platform.failNext("unknown");
  assert.equal((await send("hold", "feishu")).reason, "uncertain");
  advance(100);
  await host.drain();
  assert(!w.platform.sent().some(m => m.message.key === "hold"));
  const db = new Store(dataDir);
  assert(db.retry("hold", 0));
  db.close();
  await host.drain();
  assert.equal((await send("hold", "feishu")).channel, "feishu");
  w.platform.failNext("timeout");
  assert.equal((await send("idempotent", "weixin")).reason, "queued");
  advance(10);
  await host.drain();
  assert.equal((await send("idempotent", "weixin")).channel, "weixin");
});

test("urgent unknown 只切换一次且跳过结果不明的旧通道", async t => {
  const { host, advance, channel, bind } = await setup(t, { config: { delivery: { retryBaseMs: 10 } } });
  const f = channel("feishu", { idempotentSend: false });
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  f.platform.failNext("unknown");
  w.platform.failNext("network");
  const delivery = { key: "switch", text: "同一条", urgent: true, preferChannel: "feishu" };
  assert.equal((await host.deliver(delivery)).reason, "queued");
  advance(10);
  await host.drain();
  assert.equal((await host.deliver(delivery)).channel, "weixin");
  assert(!f.platform.sent().some(m => m.message.key === delivery.key));
});

test("topic 首条引用、thread 退化、拆分回执和图片降级", async t => {
  const { host, channel, bind, messages } = await setup(t, { config: { topics: "thread" } });
  const { platform } = channel("feishu", { threads: false, outbound: ["text"], maxTextLength: 100 });
  await bind(platform);
  await host.deliver({ key: "anchor", topic: "mail:4", text: "x".repeat(170), urgent: false });
  const parts = platform.sent().filter(item => item.message.key === "anchor");
  assert.equal(parts.length, 2);
  await host.deliver({ key: "later", topic: "mail:4", text: "后续", urgent: false,
    attachments: [{ kind: "image", name: "图.png", mime: "image/png", path: "/fake.png" }] });
  const item = platform.sent().find(item => item.message.key.startsWith("later:attachments:"))!;
  assert.equal(item.message.replyTo, parts[0].messageId);
  assert.equal(item.message.inThread, undefined);
  assert.match(item.message.text, /图.png/);
  await platform.injectText("引用第二段", { replyTo: parts[1].messageId });
  await host.drain();
  assert.equal(messages.at(-1)?.topic, "mail:4");
  assert.equal(messages.at(-1)?.replyToKey, "anchor");
});

test("按钮 token 在回执前可用，非 ASCII id 还原，随后点击忽略", async t => {
  const actions: InboundAction[] = [];
  let service: PaAgentmsg | undefined;
  const { host, channel, bind } = await setup(t, { agentmsg: () => service });
  const { adapter, platform } = channel();
  await bind(platform);
  service = agentmsg({ async userAction(a) { actions.push(a); return { accepted: true, duplicate: false }; } });
  const real = adapter.send.bind(adapter);
  const wait = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  adapter.send = async m => {
    const result = await real(m);
    if (m.key === "buttons") { sent.resolve(); await wait.promise; }
    return result;
  };
  const original = "中文按钮";
  const delivered = host.deliver({ key: "buttons", text: "办吗？", urgent: false,
    buttons: [{ id: original, label: "好的，发吧" }, { id: "no", label: "等等" }] });
  await sent.promise;
  const item = platform.sent().find(item => item.message.key === "buttons")!;
  const [first, second] = item.message.buttons!;
  assert.match(first.id, /^[A-Za-z0-9_-]{8}\.\d+$/);
  await platform.clickButton(item.messageId, first.id, { senderId: "stranger" });
  await platform.clickButton(item.messageId, first.id);
  await platform.clickButton(item.messageId, second.id);
  for (let i = 0; i < 10 && actions.length === 0; i++) await delay(1);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].buttonId, original);
  assert.equal(actions[0].key, "buttons");
  wait.resolve();
  await delivered;
  await host.drain();
  assert.match(platform.edits().at(-1)!.message.text, /已选：好的/);
});

test("审批只接受绑定主人和明确短语，未引用单审批时可答", async t => {
  const { host, channel, bind, messages } = await setup(t);
  const { platform } = channel();
  assert.equal(await host.requestApproval({ toolName: "publish" }), "unavailable");
  await bind(platform);
  const approve = host.requestApproval({ id: "quoted", toolName: "publish", detail: "发布测试" });
  await host.drain();
  const card = platform.sent().at(-1)!;
  assert.equal(card.message.presentation?.kind, "approval");
  await platform.clickButton(card.messageId, card.message.buttons![0].id, { senderId: "other" });
  await platform.injectText("可以，我想先看看参数", { replyTo: card.messageId });
  await platform.injectText("OK", { replyTo: card.messageId });
  assert.equal(await approve, "allowed-once");
  await host.drain();
  assert.equal(messages.at(-1)?.text, "可以，我想先看看参数");
  const reject = host.requestApproval({ id: "unquoted", toolName: "publish" });
  await host.drain();
  await platform.injectText("拒绝");
  assert.equal(await reject, "rejected");
  await host.drain();
  assert(platform.edits().some(x => x.message.text.includes("没同意")));
});

test("审批超时仍在发送中也到点拒绝，晚点回执仍更新卡片", async t => {
  const { host, channel, bind, advance } = await setup(t);
  const { adapter, platform } = channel();
  await bind(platform);
  const real = adapter.send.bind(adapter);
  const transmitting = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  adapter.send = async m => {
    if (m.presentation?.kind === "approval") { transmitting.resolve(); await finish.promise; }
    return real(m);
  };
  const approval = host.requestApproval({ toolName: "publish", timeoutMs: 15 });
  await transmitting.promise;
  advance(15);
  assert.equal(await approval, "rejected");
  finish.resolve();
  await host.drain();
  assert(platform.edits().some(x => x.message.text.includes("没回，我就先不做了")));
});

test("重启作废审批，晚到点击只提示一次，已结束卡片不补投", async t => {
  const first = await setup(t);
  const { adapter, platform } = first.channel();
  await first.bind(platform);
  const approval = first.host.requestApproval({ id: "restart", toolName: "publish" });
  await first.host.drain();
  const card = platform.sent().at(-1)!;
  await first.host.stop();
  assert.equal(await approval, "cancelled");
  const second = await setup(t, { dataDir: first.dataDir });
  second.host.register(adapter);
  await second.host.drain();
  assert(platform.edits().some(x => x.message.text.includes("PA 重启过")));
  for (let i = 0; i < 2; i++) await platform.clickButton(card.messageId, card.message.buttons![0].id);
  await second.host.drain();
  assert.equal(platform.sent().filter(m => m.message.text.includes("已经过期")).length, 1);
});

test("群聊 relay 引用来信并优先原会话重试，typing 和 turnId 幂等", async t => {
  const { host, channel, bind } = await setup(t);
  const { platform } = channel();
  await bind(platform);
  const id = await platform.injectGroupText("群里请求", { mentionedBot: true });
  host.relay.begin({ turnId: "group", messageIds: [id] });
  platform.failNext("network");
  await host.relay.end("group", "群回复");
  await host.relay.end("group", "不重复");
  assert(platform.typings.includes("group"));
  const writes = platform.sent().filter(m => m.message.key === "relay:group");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].message.replyTo, id.split(":").at(-1));
  assert.equal(writes[0].message.conversation, "group");
});

test("流式先发送占位，最终 edit 重试并发出余段", async t => {
  const { host, channel, bind, advance } = await setup(t, { config: { relay: { streamFirstMs: 2, streamEveryMs: 2 } } });
  const { platform } = channel("feishu", { maxTextLength: 100 });
  await bind(platform);
  const id = await platform.injectText("流式");
  host.relay.begin({ turnId: "stream", messageIds: [id] });
  host.relay.delta("stream", "先显示");
  advance(2);
  for (let i = 0; i < 20 && !platform.sent().some(m => m.message.text === "先显示…"); i++) await delay(2);
  assert(platform.sent().some(m => m.message.text === "先显示…"));
  platform.failNext("network");
  const text = "这是一段。\n\n".repeat(25);
  await host.relay.end("stream", text);
  await host.drain();
  const edited = platform.edits().at(-1)!;
  const other = platform.sent().filter(m => m.message.key.startsWith("relay:stream:rest"));
  assert.equal(edited.message.text + other.map(m => m.message.text).join(""), text);
  assert.equal(edited.message.conversation, "dm");
});

test("Markdown 优先段落、句子和断行，保留可容纳的 fenced 代码块", () => {
  const text = "一句。又一句。\n\n```ts\nconsole.log(1);\n```\n\n后一句。";
  const parts = splitMarkdown(text, 32);
  assert.equal(parts.join(""), text);
  assert(parts.every(p => p.length <= 32));
  assert(parts.some(p => p.includes("```ts\nconsole.log(1);\n```")));
});

test("SIGKILL 发生在 send 内，重启对非幂等 hold、幂等原路重试", async t => {
  for (const idempotent of [false, true]) {
    const dir = await mkdtemp(join(tmpdir(), "pa-host-crash-"));
    const child = fork(new URL("./crash-child.ts", import.meta.url), [dir, String(idempotent)], { silent: true });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    const [message] = await once(child, "message");
    assert.equal(message, "in-send");
    const exit = once(child, "exit");
    child.kill("SIGKILL");
    assert.deepEqual(await exit, [null, "SIGKILL"]);
    const { host, channel } = await setup(t, { dataDir: dir, now: Date.now });
    const db = new Store(dir);
    const recovered = db.get<{ retrySince: number; pinned: string | null }>("SELECT retrySince,pinned FROM outbox WHERE key='crash'");
    db.close();
    assert.equal(typeof recovered?.retrySince, "number");
    assert.equal(!!recovered?.pinned, idempotent);
    const { platform } = channel("feishu", { idempotentSend: idempotent });
    await host.drain();
    const result = await host.deliver({ key: "crash", text: "崩溃中", urgent: false });
    if (idempotent) {
      assert.equal(result.delivered, true);
      assert.equal(platform.sent().filter(m => m.message.key === "crash").length, 1);
    } else {
      assert.equal(result.reason, "uncertain");
      assert.equal(platform.sent().length, 0);
    }
  }
});

test("按窗口状态排队，主人来信重新打开窗口后立即补发", async t => {
  const { host, channel, bind, advance } = await setup(t);
  const { platform } = channel("weixin", { proactive: { mode: "window", windowHours: 0.001 } });
  await bind(platform);
  advance(3601);
  const d = { key: "window-queue", text: "窗口补发", urgent: false };
  assert.equal((await host.deliver(d)).reason, "queued");
  assert.equal(host.status()[0].windowOpen, false);
  await platform.injectText("又来了");
  await host.drain();
  assert.equal(host.status()[0].windowOpen, true);
  assert.equal((await host.deliver(d)).delivered, true);
});

test("原始数字按钮走 main.followup，按钮引起的回复能回原会话", async t => {
  const { host, channel, bind, messages } = await setup(t);
  const { platform } = channel("weixin", { buttons: false });
  await bind(platform);
  await host.deliver({ key: "number", text: "点一下", urgent: false, buttons: [{ id: "yes", label: "好的，发吧" }] });
  const item = platform.sent().at(-1)!;
  await platform.replyNumber(item.messageId, 1);
  await host.drain();
  const reply = messages.at(-1)!;
  assert.equal(reply.text, "[点了按钮] 好的，发吧");
  host.relay.begin({ turnId: "button-turn", messageIds: [reply.id] });
  await host.relay.end("button-turn", "按钮往返完成");
  assert.equal(platform.sent().at(-1)?.message.text, "按钮往返完成");
});

for (const scenario of ["私聊", "群聊", "重复点击", "重启后重投"] as const) {
  test(`paAgentmsg 原样回传入站 ID，按钮回复回到原会话（${scenario}）`, { timeout: 5000 }, async t => {
    let activeHost: ChannelHost;
    let readyForClick = scenario !== "重启后重投";
    const actionIds: string[] = [];
    const echo = async (id: string, text: string) => {
      activeHost.relay.begin({ turnId: id, messageIds: [id] });
      await activeHost.relay.end(id, text);
      return { accepted: true, duplicate: false };
    };
    const service = agentmsg({
      userMessage: m => echo(m.id, `收到：${m.text}`),
      async userAction(a) {
        actionIds.push(a.id);
        if (!readyForClick) return { accepted: false, duplicate: false };
        return echo(a.id, `已处理：${a.buttonId}`);
      },
    });
    const config = { agentmsg: () => service, config: { delivery: { retryBaseMs: 10 } } };
    const before = await setup(t, config);
    activeHost = before.host;
    const { adapter, platform } = before.channel();
    await before.bind(platform);
    const group = scenario === "群聊";
    const sourceId = group
      ? await platform.injectGroupText("请发按钮", { mentionedBot: true })
      : await platform.injectText("请发按钮");
    await activeHost.drain();
    assert(platform.sent().some(item => item.message.text === "收到：请发按钮"));
    await activeHost.deliver({ key: "echo-buttons", text: "选一个", urgent: false, inReplyTo: sourceId,
      buttons: [{ id: "yes", label: "好" }, { id: "no", label: "算了" }] });
    const item = platform.sent().find(sent => sent.message.key === "echo-buttons")!;
    await platform.clickButton(item.messageId, item.message.buttons![0].id);
    await activeHost.drain();
    assert.match(actionIds[0], /^action:feishu:action:/);
    if (scenario === "重复点击") {
      await platform.clickButton(item.messageId, item.message.buttons![0].id);
      await platform.clickButton(item.messageId, item.message.buttons![1].id);
      await activeHost.drain();
    }
    if (scenario === "重启后重投") {
      assert(!platform.sent().some(sent => sent.message.text.startsWith("已处理")));
      await activeHost.stop();
      const after = await setup(t, { ...config, dataDir: before.dataDir }, before.time() + 10);
      activeHost = after.host;
      readyForClick = true;
      activeHost.register(adapter);
      await activeHost.drain();
    }
    assert.deepEqual(actionIds, scenario === "重启后重投" ? [actionIds[0], actionIds[0]] : [actionIds[0]]);
    const replies = platform.sent().filter(sent => sent.message.text.startsWith("已处理"));
    assert.equal(replies.length, 1);
    assert.equal(replies[0].message.text, "已处理：yes");
    assert.equal(replies[0].message.conversation, group ? "group" : "dm");
    assert.equal(replies[0].message.replyTo, group ? item.messageId : undefined);
  });
}

const turnFailureNotice = "刚才出了点岔子，没弄成。你再说一遍我重试？";

for (const viaAgentmsg of [false, true]) {
  for (const draft of [false, true]) {
    test(`失败轮次使用入站投递端判定是否提示（${viaAgentmsg ? "agentmsg" : "main"}，${draft ? "有" : "无"}草稿）`, async t => {
      const service = agentmsg({});
      let currentService = viaAgentmsg ? service : undefined;
      const { host, channel, bind, advance } = await setup(t, {
        agentmsg: () => currentService, config: { relay: { streamFirstMs: 5 } },
      });
      const { platform } = channel();
      await bind(platform);
      const id = await platform.injectText("接下来会失败");
      await host.drain();
      currentService = viaAgentmsg ? undefined : service;
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const turnId = "failed-turn";
      host.relay.begin({ turnId, messageIds: [id] });
      if (draft) {
        host.relay.delta(turnId, "先发一半");
        advance(5);
        t.mock.timers.tick(5);
        await host.drain();
        assert(platform.sent().some(sent => sent.message.text === "先发一半…" && sent.message.partial === true));
      }
      await host.relay.end(turnId, "", { failed: true });
      assert.equal(platform.sent().filter(sent => sent.message.text === turnFailureNotice).length, viaAgentmsg || draft ? 0 : 1);
      const finalEdits = platform.edits().filter(item => item.message.key === "relay:failed-turn:edit");
      assert.equal(finalEdits.length, draft ? 1 : 0);
      if (draft) {
        assert.equal(finalEdits[0].message.text, "先发一半");
        assert.equal(finalEdits[0].message.partial, undefined);
      }
    });
  }
}

test("relay 缺少入站记录才警告，已解绑、显式禁止或无来源的轮次保持安静", async t => {
  const warnings: string[] = [];
  const { host, channel, bind } = await setup(t, { log: (level, msg) => { if (level === "warn") warnings.push(msg); } });
  const { platform } = channel();
  await bind(platform);
  const known = await platform.injectText("隐私正文");
  host.relay.begin({ turnId: "missing", messageIds: ["unknown-id"] });
  await host.relay.end("missing", "不应发出的回复");
  host.relay.begin({ turnId: "suppressed", messageIds: ["another-unknown"], suppress: true });
  await host.relay.end("suppressed", "不应发出的回复");
  host.relay.begin({ turnId: "scheduled", messageIds: [] });
  await host.relay.end("scheduled", "定时消息");
  assert(platform.sent().some(sent => sent.message.text === "定时消息"));
  assert(host.pairing.unbind("feishu", "bot", "owner"));
  host.relay.begin({ turnId: "unbound", messageIds: [known] });
  await host.relay.end("unbound", "不应发出的回复");
  assert.deepEqual(warnings, ["找不到通道回复对应的入站记录"]);
  assert(!platform.sent().some(sent => sent.message.text === "不应发出的回复"));
});

test("实际 host 发送超时按 unknown，未落库的重试不会并发 send", async t => {
  const { host, channel, bind } = await setup(t);
  const { platform, adapter } = channel("feishu", { idempotentSend: false });
  await bind(platform);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const entered = Promise.withResolvers<void>();
  adapter.send = () => {
    calls++;
    entered.resolve();
    return new Promise<SendResult>(() => {});
  };
  const d = { key: "timeout", text: "等超时", urgent: false };
  const first = host.deliver(d);
  const concurrent = host.deliver(d);
  await entered.promise;
  t.mock.timers.tick(60_000);
  assert.equal((await first).reason, "uncertain");
  assert.equal((await concurrent).reason, "uncertain");
  assert.equal(calls, 1);
});

test("SIGKILL 后补投已确认入站，同一会话的后续消息保序", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pa-host-inbound-crash-"));
  const child = fork(new URL("./crash-child.ts", import.meta.url), [dir, "inbound"], { silent: true });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  assert.equal((await once(child, "message"))[0], "in-followup");
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  const { host, messages } = await setup(t, { dataDir: dir, now: Date.now });
  await host.drain();
  assert.deepEqual(messages.map(m => m.text), ["落库以后杀进程", "紧接着的第二条"]);
  await host.drain();
  assert.equal(messages.length, 2);
});

test("挂起的发送只占用一个会话，别的通道和审批独立完成，同道 urgent 优先且保序", { timeout: 5000 }, async t => {
  const { host, channel, bind } = await setup(t);
  const f = channel("feishu");
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  const group = await f.platform.injectGroupText("另一道", { mentionedBot: true });
  const blocker = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const send = f.adapter.send.bind(f.adapter);
  f.adapter.send = async m => {
    if (m.key === "stuck") { entered.resolve(); await blocker.promise; }
    return send(m);
  };
  const deliver = (key: string, preferChannel = "feishu", urgent = false) =>
    host.deliver({ key, text: key, urgent, preferChannel });
  const first = deliver("stuck");
  await entered.promise;
  const normal1 = deliver("normal1");
  const normal2 = deliver("normal2");
  const urgent = deliver("urgent", "feishu", true);
  assert.equal((await deliver("another-channel", "weixin")).channel, "weixin");
  assert.equal((await host.deliver({ key: "same-channel-group", text: "另一会话", urgent: false, inReplyTo: group })).channel, "feishu");
  assert.equal(f.platform.sent().at(-1)?.message.conversation, "group");
  await w.platform.injectText("审批回到微信");
  const approval = host.requestApproval({ id: "while-stuck", toolName: "mail" });
  for (let i = 0; i < 50 && !w.platform.sent().some(m => m.message.key === "approval:while-stuck"); i++) await delay(2);
  const card = w.platform.sent().find(m => m.message.key === "approval:while-stuck")!;
  assert(card);
  await w.platform.clickButton(card.messageId, card.message.buttons![0].id);
  assert.equal(await approval, "allowed-once");
  assert(w.platform.edits().some(m => m.messageId === card.messageId));
  assert(!f.platform.sent().some(m => m.message.key === "stuck"));
  blocker.resolve();
  await Promise.all([first, normal1, normal2, urgent]);
  assert.deepEqual(f.platform.sent().map(m => m.message.key).filter(key => ["stuck", "urgent", "normal1", "normal2"].includes(key)),
    ["stuck", "urgent", "normal1", "normal2"]);
});

test("配置的 sendTimeoutMs 生效，等待超时期间同 key 不会同时跨通道尝试", async t => {
  const { host, channel, bind } = await setup(t, { config: { delivery: { sendTimeoutMs: 35, onUnknown: "switch" } } });
  const f = channel("feishu", { idempotentSend: false });
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = Promise.withResolvers<void>();
  f.adapter.send = () => { entered.resolve(); return new Promise<SendResult>(() => {}); };
  const message = { key: "configured-timeout", text: "要发出去", urgent: false, preferChannel: "feishu" };
  const delivery = host.deliver(message);
  const duplicate = host.deliver(message);
  await entered.promise;
  t.mock.timers.tick(34);
  assert(!w.platform.sent().some(m => m.message.key === message.key));
  t.mock.timers.tick(1);
  assert.equal((await delivery).channel, "weixin");
  assert.equal((await duplicate).channel, "weixin");
  assert.equal(w.platform.sent().filter(m => m.message.key === message.key).length, 1);
});

test("紧急消息按实际附件总字节数增加默认上传时限，慢上传成功后不换通道", { timeout: 5000 }, async t => {
  const { host, channel, bind, dataDir } = await setup(t, { config: { delivery: { sendTimeoutMs: 35 } } });
  const f = channel("feishu", { idempotentSend: false });
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  const attachments = [
    await outboundFile(dataDir, "一.txt", "甲".repeat(32768)),
    await outboundFile(dataDir, "二.txt", "b".repeat(32768)),
  ];
  const entered = Promise.withResolvers<void>();
  const uploaded = Promise.withResolvers<void>();
  const send = f.adapter.send.bind(f.adapter);
  f.adapter.send = async m => {
    entered.resolve();
    await uploaded.promise;
    return send(m);
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const key = "slow-urgent-upload";
  const delivered = host.deliver({ key, text: "文件在这里", attachments, urgent: true, preferChannel: "feishu" });
  await entered.promise;
  // 128 KiB / 65,536 bytes per second = 2 s.
  t.mock.timers.tick(2034);
  uploaded.resolve();
  assert.equal((await delivered).channel, "feishu");
  assert.equal(f.platform.sent().filter(item => item.message.key === key).length, 1);
  assert(!w.platform.sent().some(item => item.message.key === key));
});

test("原路立即重试重新计算上传时限，已读不到大小的附件按零字节算", { timeout: 5000 }, async t => {
  const { host, channel, bind, dataDir, time } = await setup(t, {
    config: { delivery: { sendTimeoutMs: 35, minUploadBytesPerSecond: 1000 } },
  });
  const f = channel("feishu", { idempotentSend: false });
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  const retained = await outboundFile(dataDir, "仍在.txt", "甲");
  const removed = await outboundFile(dataDir, "会移走.txt", "b".repeat(32));
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  f.adapter.send = async m => {
    assert.equal(m.attachments?.length, 2);
    if (++calls === 1) {
      await rename(removed.path, removed.path + ".moved");
      return { ok: false, reason: "network", detail: "模拟网络错误" };
    }
    entered.resolve();
    return new Promise<SendResult>(() => {});
  };
  const message = { key: "retry-slow-upload", text: "重试附件", attachments: [retained, removed], urgent: true };
  const store = new Store(dataDir);
  try {
    enqueue(store, { ...message, retryFirst: true, destination: { channel: "feishu", account: "bot", conversation: "dm" } }, time());
  } finally {
    store.close();
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delivered = host.deliver(message);
  await entered.promise;
  t.mock.timers.tick(37);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert(!w.platform.sent().some(item => item.message.key === message.key));
  t.mock.timers.tick(1);
  assert.equal((await delivered).channel, "weixin");
  assert.equal(calls, 2);
});

test("附件全部降级为文字时仍使用基础发送时限", { timeout: 5000 }, async t => {
  const { host, channel, bind, dataDir } = await setup(t, { config: { delivery: { sendTimeoutMs: 35 } } });
  const { adapter, platform } = channel("feishu", { outbound: ["text"], idempotentSend: false });
  await bind(platform);
  const file = await outboundFile(dataDir, "无法发送.txt", "a".repeat(65536));
  const entered = Promise.withResolvers<OutboundMessage>();
  adapter.send = m => {
    entered.resolve(m);
    return new Promise<SendResult>(() => {});
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delivered = host.deliver({ key: "text-budget", text: "正文", attachments: [file], urgent: false });
  const outbound = await entered.promise;
  assert.equal(outbound.attachments, undefined);
  assert.match(outbound.text, /无法发送\.txt/);
  t.mock.timers.tick(35);
  assert.equal((await delivered).reason, "uncertain");
});

test("收件人声明完整，inReplyTo 走原群聊，preferChannel 可覆盖", async t => {
  const { host, channel, bind } = await setup(t);
  const f = channel("feishu");
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  const id = await f.platform.injectGroupText("请回复原群", { mentionedBot: true });
  await w.platform.injectText("最近使用微信");
  assert.equal(host.recipient.id, "pa-imgateway");
  assert.equal(host.recipient.priority, 0);
  assert.equal(host.recipient.relayChannels, "all");
  const d = { key: "reply-here", text: "回复原群", urgent: false, inReplyTo: id };
  assert.equal((await host.recipient.deliver(d)).channel, "feishu");
  assert.equal(f.platform.sent().at(-1)?.message.conversation, "group");
  assert.equal(f.platform.sent().at(-1)?.message.replyTo, id.split(":").at(-1));
  assert.equal((await host.deliver({ ...d, key: "prefer-weixin", preferChannel: "weixin" })).channel, "weixin");
});

test("loader 就绪前只落库，已有会话消息保留，未交付的 main 记录可改发 agentmsg", async t => {
  let ready = false;
  let service: PaAgentmsg | undefined;
  let admittedId: string | undefined;
  const attempts: string[] = [];
  const handed: string[] = [];
  const { host, channel, bind, advance } = await setup(t, {
    ready: () => ready, agentmsg: () => service, config: { delivery: { retryBaseMs: 2 } },
    main: {
      async followup(m) {
        attempts.push(m.text);
        if (m.text !== "第一次来") throw new Error("模拟 DSH 启动竞态");
      },
      async hasMessage(id) { return id === admittedId; },
    },
  });
  const { platform } = channel();
  await bind(platform);
  const id1 = await platform.injectText("尚未进主会话");
  const id2 = await platform.injectText("已进主会话", { conversation: "dm2" });
  assert.notEqual(id1, id2);
  await host.drain();
  assert.equal(attempts.length, 0);
  ready = true;
  await host.drain();
  assert(attempts.includes("尚未进主会话") && attempts.includes("已进主会话"));
  admittedId = id2;
  service = agentmsg({ async userMessage(m) { handed.push(m.id); return { accepted: true, duplicate: false }; } });
  advance(2);
  await host.drain();
  assert.deepEqual(handed, [id1]);
});

test("agentmsg 明确未接收后可回 main，结果未知时仍留在原投递端", async t => {
  let service: PaAgentmsg | undefined;
  const { host, channel, bind, messages, advance } = await setup(t, {
    agentmsg: () => service, config: { delivery: { retryBaseMs: 2 } },
  });
  const { platform } = channel();
  await bind(platform);
  service = agentmsg({ async userMessage(m) {
    if (m.text === "结果未知") throw new Error("连接断开");
    return { accepted: false, duplicate: false };
  } });
  await platform.injectText("明确未收");
  await platform.injectText("结果未知", { conversation: "second" });
  await host.drain();
  service = undefined;
  advance(2);
  await host.drain();
  assert(messages.some(m => m.text === "明确未收"));
  assert(!messages.some(m => m.text === "结果未知"));
});

test("SIGKILL 后用最后一次流式文本收尾，重启 edit 不带 partial", { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pa-host-stream-crash-"));
  const child = fork(new URL("./crash-child.ts", import.meta.url), [dir, "stream"], { silent: true });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const [{ draft }] = await once(child, "message") as [{ draft: string }];
  assert(draft);
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  const { host, channel } = await setup(t, { dataDir: dir, now: Date.now });
  const { adapter, platform } = channel();
  const edits: { id: string; message: OutboundMessage }[] = [];
  adapter.edit = async (_c, id, message) => { edits.push({ id, message }); return { ok: true, messageIds: [id] }; };
  await host.drain();
  assert.equal(edits.length, 1);
  assert.equal(edits[0].id, draft);
  assert.equal(edits[0].message.text, "最近一段（说到一半断了）");
  assert.equal(edits[0].message.partial, undefined);
  assert(!platform.sent().some(m => m.message.text.includes("说到一半")));
});

test("流式首发与中间 edit 带 partial，别的会话阻塞时照常更新和定稿", { timeout: 5000 }, async t => {
  const { host, channel, bind, advance } = await setup(t, { config: { relay: { streamFirstMs: 2, streamEveryMs: 2 } } });
  const f = channel("feishu");
  const w = channel("weixin", { editNeedsPartial: true });
  await bind(f.platform);
  await bind(w.platform);
  const blocker = Promise.withResolvers<SendResult>();
  const entered = Promise.withResolvers<void>();
  f.adapter.send = () => { entered.resolve(); return blocker.promise; };
  const waiting = host.deliver({ key: "other-lane", text: "挂住", urgent: false, preferChannel: "feishu" });
  await entered.promise;
  const id = await w.platform.injectText("流式对话");
  host.relay.begin({ turnId: "partial", messageIds: [id] });
  host.relay.delta("partial", "开头");
  advance(2);
  for (let i = 0; i < 50 && !w.platform.sent().some(m => m.message.partial); i++) await delay(2);
  assert.equal(w.platform.sent().at(-1)?.message.partial, true);
  host.relay.delta("partial", "中间");
  advance(2);
  for (let i = 0; i < 50 && !w.platform.edits().some(m => m.message.text === "中间…"); i++) await delay(2);
  assert.equal(w.platform.edits().at(-1)?.message.partial, true);
  await host.relay.end("partial", "定稿");
  assert.equal(w.platform.edits().at(-1)?.message.text, "定稿");
  assert.equal(w.platform.edits().at(-1)?.message.partial, undefined);
  blocker.resolve({ ok: true, messageIds: ["done"] });
  await waiting;
});

test("追加消息切换 reply 路由，已完成的前一段单独发，未完成的只发最终段", async t => {
  const { host, channel, bind } = await setup(t);
  const { platform } = channel();
  await bind(platform);
  const a = await platform.injectText("A", { conversation: "alpha" });
  const b = await platform.injectText("B", { conversation: "beta" });
  host.relay.begin({ turnId: "steer", messageIds: [a] });
  host.relay.begin({ turnId: "steer", messageIds: [b], previousText: "已经答完 A" });
  await host.relay.end("steer", "最终回答 B");
  const segment = platform.sent().filter(m => m.message.key.startsWith("relay:steer"));
  assert.deepEqual(segment.map(m => [m.message.conversation, m.message.text]), [["alpha", "已经答完 A"], ["beta", "最终回答 B"]]);
  host.relay.begin({ turnId: "move", messageIds: [a] });
  host.relay.begin({ turnId: "move", messageIds: [a, b] });
  await host.relay.end("move", "只给 B");
  assert.deepEqual(platform.sent().filter(m => m.message.key.startsWith("relay:move")).map(m => m.message.conversation), ["beta"]);
});

test("审批点击在 ack 前改卡片，跨天时间和标题、摘要保留", async t => {
  const initial = new Date(2026, 10, 29, 23, 59).getTime();
  const { host, channel, bind, advance } = await setup(t, {}, initial);
  const { platform } = channel();
  await bind(platform);
  const outcome = host.requestApproval({ toolName: "mail", title: "给老王发邮件", reason: "他在等确认", detail: "**收件人**：老王" });
  await host.drain();
  const card = platform.sent().at(-1)!;
  assert.equal(card.message.text.split("\n\n")[0], card.message.presentation?.title);
  advance(62_000);
  await platform.clickButton(card.messageId, card.message.buttons![0].id);
  assert.equal(await outcome, "allowed-once");
  const edit = platform.edits().at(-1)?.message;
  assert.match(edit!.text, /\n\n✅ 已同意 · 2026-11-30 00:00/);
  assert.match(edit!.text, /他在等确认\n\n\*\*收件人\*\*：老王/);
  assert.equal(edit!.text.split("\n\n")[0], edit?.presentation?.title);
  assert.equal(edit!.text.split("给老王发邮件").length - 1, 1);
  assert.equal(edit?.presentation?.title, "已同意：给老王发邮件");
  assert.equal(edit?.presentation?.tone, "success");
});

test("审批 edit 最多等两秒，自己的点击失败后无重复通知", async t => {
  const { host, channel, bind } = await setup(t);
  const { adapter, platform } = channel();
  await bind(platform);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const outcome = host.requestApproval({ toolName: "mail" });
  await host.drain();
  const card = platform.sent().at(-1)!;
  const entered = Promise.withResolvers<void>();
  adapter.edit = () => { entered.resolve(); return new Promise<SendResult>(() => {}); };
  let acknowledged = false;
  const clicked = platform.clickButton(card.messageId, card.message.buttons![1].id).then(() => { acknowledged = true; });
  await entered.promise;
  t.mock.timers.tick(1999);
  await Promise.resolve();
  assert.equal(acknowledged, false);
  t.mock.timers.tick(1);
  await clicked;
  assert.equal(await outcome, "rejected");
  await host.drain();
  assert.equal(platform.sent().filter(m => m.message.key.startsWith(card.message.key + ":result:")).length, 0);
});

test("审批无法 edit 时为取消、网页应答和超时发短通知", async t => {
  const { host, channel, bind, advance } = await setup(t);
  const { adapter, platform } = channel();
  await bind(platform);
  adapter.edit = async () => ({ ok: false, reason: "unsupported", detail: "不可改" });
  for (const [id, reason, pattern] of [
    ["abort", "cancel", /这件事取消了 · \d\d:\d\d/],
    ["web", "pa-answered-elsewhere", /在网页上处理了 · \d\d:\d\d/],
  ] as const) {
    const controller = new AbortController();
    const result = host.requestApproval({ id, toolName: "mail", signal: controller.signal, detail: "这段参数只在卡片显示" });
    await host.drain();
    controller.abort(reason);
    assert.equal(await result, "cancelled");
    await host.drain();
    const notice = platform.sent().find(m => m.message.key.startsWith(`approval:${id}:result:`))!;
    assert.match(notice.message.text, pattern);
    assert(!notice.message.text.includes("这段参数"));
  }
  const timed = host.requestApproval({ id: "time", toolName: "mail", timeoutMs: 1_800_000 });
  await host.drain();
  advance(1_800_000);
  await host.drain();
  assert.equal(await timed, "rejected");
  assert(platform.sent().some(m => m.message.text.startsWith("⌛ 等了 30 分钟没回，我就先不做了")));
});

test("按钮转回 agentmsg 保留原 id 与 key，收起文本附本地时间", async t => {
  const initial = new Date().setHours(14, 2, 0, 0);
  const actions: InboundAction[] = [];
  const { host, channel, bind } = await setup(t, { agentmsg: () => agentmsg({
    async userAction(a) { actions.push(a); return { accepted: true, duplicate: false }; },
  }) }, initial);
  const { platform } = channel();
  await bind(platform);
  await host.deliver({ key: "m-90", text: "现在发吗？", urgent: false, buttons: [{ id: "m-90:1", label: "发吧" }] });
  const sent = platform.sent().at(-1)!;
  await platform.clickButton(sent.messageId, sent.message.buttons![0].id);
  await host.drain();
  assert.equal(actions[0]?.buttonId, "m-90:1");
  assert.equal(actions[0]?.key, "m-90");
  assert.match(platform.edits().at(-1)!.message.text, /已选：发吧 · 14:02$/);
});

test("定时清理按正文、入站 id、送达出站的不同期限保留，排队消息和配对数据保留", async t => {
  const day = 86_400_000;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { dataDir, host, channel, bind, messages, advance, time } = await setup(t, {
    config: { pairing: { ttlMs: 10 * day }, retention: { inboundBodyDays: 2, inboundIdDays: 7, outboundDays: 4 } },
  });
  const { platform } = channel();
  await bind(platform);
  const image = await platform.injectImage();
  const stranger = await platform.injectText("配对还有效", { senderId: "stranger", conversation: "stranger" });
  const delivered = { key: "retention-sent", text: "已送达", topic: "retention", urgent: false, buttons: [{ id: "ok", label: "可以" }] };
  await host.deliver(delivered);
  await host.drain();
  const filepath = messages.find(m => m.id === image)!.attachments[0].path;
  const read = new Store(dataDir);
  t.after(() => read.close());
  assert(existsSync(filepath));
  advance(2 * day);
  t.mock.timers.tick(1000);
  for (let i = 0; i < 40 && read.get("SELECT 1 FROM attachment_gc WHERE path=?", filepath); i++) await delay(2);
  assert(!existsSync(filepath));
  assert(read.get("SELECT 1 FROM inbox WHERE id=? AND purged=1 AND json_array_length(json_extract(payload,'$.attachments'))=0", image));
  const count = messages.length;
  await platform.redeliver(image);
  await host.drain();
  assert.equal(messages.length, count);
  assert(read.get("SELECT 1 FROM outbox WHERE key=?", delivered.key));
  platform.disconnect();
  await host.deliver({ key: "keep-queued", text: "待发", urgent: false });
  advance(2 * day);
  t.mock.timers.tick(1000);
  await host.drain();
  assert(!read.get("SELECT 1 FROM outbox WHERE key=?", delivered.key));
  assert(!read.get("SELECT 1 FROM receipt WHERE key=?", delivered.key));
  assert(!read.get("SELECT 1 FROM token WHERE key=?", delivered.key));
  assert(!read.get("SELECT 1 FROM topic WHERE topic=?", delivered.topic));
  assert(read.get("SELECT 1 FROM outbox WHERE key='keep-queued' AND state='queued'"));
  advance(3 * day);
  t.mock.timers.tick(1000);
  await host.drain();
  assert(!read.get("SELECT 1 FROM inbox WHERE id=?", image));
  assert(read.get("SELECT 1 FROM inbox WHERE id=? AND purged=0", stranger));
  assert(host.pairing.list().some(pair => pair.senderId === "stranger"));
  await platform.reconnect();
  await platform.injectText("清理后新消息");
  await host.drain();
  assert.equal(host.status()[0].lastInboundAt, time());
});

test("纯媒体出站可以使用只支持图片的适配器", async t => {
  const { host, channel, bind, dataDir } = await setup(t);
  const { platform, adapter } = channel();
  await bind(platform);
  adapter.capabilities.outbound = ["image"];
  const path = join(dataDir, "image-fixture.png");
  await writeFile(path, "fixture");
  const hit = await host.deliver({ key: "image-only", text: "", urgent: false, attachments: [{ kind: "image", path, mime: "image/png" }] });
  assert.equal(hit.delivered, true);
  assert.equal(platform.sent().at(-1)?.message.text, "");
  assert.equal(platform.sent().at(-1)?.message.attachments?.[0].kind, "image");
  assert.equal((await host.deliver({ key: "requires-text", text: "正文", urgent: false })).reason, "queued");
});

test("升级既有库时为旧按钮的未知 handoff 保留原投递端", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pa-host-db-migration-"));
  const old = new Store(dir);
  old.db.exec("DROP INDEX inbox_retention");
  old.db.exec("ALTER TABLE inbox DROP COLUMN finishedAt");
  old.db.exec("ALTER TABLE inbox DROP COLUMN purged");
  old.db.exec("DROP INDEX outbox_retention");
  old.db.exec("ALTER TABLE outbox DROP COLUMN finishedAt");
  old.run(`INSERT INTO inbox (id,payload,kind,channel,account,conversation,state,due,dispatch)
    VALUES ('action:old','{}','action','feishu','bot','dm','pending',123,'agentmsg')`);
  old.close();
  const migrated = new Store(dir);
  t.after(() => migrated.close());
  assert.equal(migrated.get<{ handedAt: number }>("SELECT handedAt FROM inbox WHERE id='action:old'")?.handedAt, 123);
  assert(migrated.all<{ name: string }>("PRAGMA table_info(outbox)").some(column => column.name === "finishedAt"));
});

test("原平台按钮证明消息已送达时，排队中的跨通道尝试会撤销", { timeout: 5000 }, async t => {
  let service: PaAgentmsg | undefined;
  const { host, channel, bind } = await setup(t, { agentmsg: () => service, config: { delivery: { onUnknown: "switch" } } });
  const f = channel("feishu", { idempotentSend: false });
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  const waiting = Promise.withResolvers<void>();
  const occupied = Promise.withResolvers<void>();
  const sendW = w.adapter.send.bind(w.adapter);
  w.adapter.send = async m => {
    if (m.key === "occupy") { occupied.resolve(); await waiting.promise; }
    return sendW(m);
  };
  const blocker = host.deliver({ key: "occupy", text: "占用", urgent: false, preferChannel: "weixin" });
  await occupied.promise;
  const publish = f.adapter.send.bind(f.adapter);
  const lostReceipt = Promise.withResolvers<void>();
  f.adapter.send = async m => {
    const result = await publish(m);
    if (m.key !== "click-proof") return result;
    lostReceipt.resolve();
    return { ok: false, reason: "unknown", detail: "假平台回执丢了" };
  };
  const recorded = Promise.withResolvers<void>();
  service = agentmsg({ async userAction() { recorded.resolve(); return { accepted: true, duplicate: false }; } });
  const job = host.deliver({ key: "click-proof", text: "请确认", urgent: false, preferChannel: "feishu", buttons: [{ id: "yes", label: "收到" }] });
  await lostReceipt.promise;
  const item = f.platform.sent().find(m => m.message.key === "click-proof")!;
  await f.platform.clickButton(item.messageId, item.message.buttons![0].id);
  await recorded.promise;
  waiting.resolve();
  await blocker;
  assert.equal((await job).channel, "feishu");
  assert(!w.platform.sent().some(m => m.message.key === "click-proof"));
});

async function outboundFile(dataDir: string, name: string, text = "附件内容"): Promise<Attachment> {
  const path = join(dataDir, name);
  await writeFile(path, text);
  return { kind: "file", path, mime: "text/plain", name };
}

test("出站附件不存在或不是可读文件时仍发送说明，保留可用的附件", async t => {
  const { host, channel, bind, dataDir } = await setup(t);
  const { platform } = channel();
  await bind(platform);
  const good = await outboundFile(dataDir, "可读.txt");
  const missing = { ...good, path: join(dataDir, "已经消失.txt"), name: "已经消失.txt" };
  const dir = { ...good, path: dataDir, name: "是目录的附件" };
  const d = { key: "lost-files", text: "原本的文字", urgent: false, attachments: [missing, good, dir] };
  assert.equal((await host.deliver(d)).delivered, true);
  const sent = platform.sent().at(-1)!.message;
  assert.match(sent.text, /^原本的文字\n\n我没能读取这些附件：已经消失.txt、是目录的附件。$/);
  assert.deepEqual(sent.attachments, [good]);
  assert.notEqual(sent.key, d.key);

  assert.equal((await host.deliver({ ...d, key: "only-lost", text: "", attachments: [missing] })).delivered, true);
  const notice = platform.sent().at(-1)!.message;
  assert.match(notice.text, /^我没能读取这些附件：已经消失.txt。$/);
  assert.equal(notice.attachments, undefined);
});

test("附件 unsupported 先换支持附件的通道，然后在原通道尝试保留可发子集", async t => {
  const { host, channel, bind, dataDir } = await setup(t);
  const f = channel("feishu");
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  const first = await outboundFile(dataDir, "可发.txt");
  const second = await outboundFile(dataDir, "超限.txt", "大".repeat(40));
  const send = f.adapter.send.bind(f.adapter);
  const attempts: OutboundMessage[] = [];
  f.adapter.send = async m => {
    attempts.push(m);
    if (m.attachments?.some(a => a.path === second.path)) return { ok: false, reason: "unsupported", detail: "假平台大小限制" };
    return send(m);
  };
  const d = { key: "attachment-switch", preferChannel: "feishu", text: "这些文件", urgent: false, attachments: [first, second] };
  assert.equal((await host.deliver(d)).channel, "weixin");
  assert.deepEqual(attempts.map(m => m.key), [d.key]);
  assert.deepEqual(w.platform.sent().at(-1)?.message.attachments, [first, second]);
  w.unregister();
  const next = { ...d, key: "partial-attachment" };
  assert.equal((await host.deliver(next)).channel, "feishu");
  assert.equal(attempts.at(-2)?.key, next.key);
  const result = f.platform.sent().at(-1)!.message;
  assert.notEqual(result.key, next.key);
  assert.deepEqual(result.attachments, [first]);
  assert.match(result.text, /超限.txt（本机路径：/);
  assert(result.text.includes(second.path));
  await host.deliver(next);
  assert.equal(f.platform.sent().filter(item => item.message.text.startsWith(d.text)).length, 1);
});

test("唯一路由不支持文件时发送正文和本机路径，按钮、topic 和回执使用原 key", async t => {
  const { host, channel, bind, dataDir, messages } = await setup(t);
  const { platform } = channel("feishu", { outbound: ["text"] });
  await bind(platform);
  const file = await outboundFile(dataDir, "取回.txt");
  const d = { key: "keep-logical-key", text: "你要的文件", topic: "with-file", urgent: false,
    attachments: [file], buttons: [{ id: "yes", label: "好的" }] };
  assert.deepEqual(await host.deliver(d), { delivered: true, channel: "feishu" });
  const notification = platform.sent().at(-1)!;
  assert.notEqual(notification.message.key, d.key);
  assert(notification.message.text.includes(file.path));
  assert.match(notification.message.text, /^你要的文件/);
  assert.equal(notification.message.attachments, undefined);
  await platform.injectText("看到了", { replyTo: notification.messageId });
  await platform.clickButton(notification.messageId, notification.message.buttons![0].id);
  await host.drain();
  assert.deepEqual(messages.slice(-2).map(m => [m.replyToKey, m.topic]), [[d.key, d.topic], [d.key, d.topic]]);
  assert.equal((await host.deliver(d)).delivered, true);
  assert.equal(platform.sent().filter(item => item.message.key === notification.message.key).length, 1);
});

test("非紧急附件等待断线路由恢复，10 分钟到期和紧急消息直接降级", async t => {
  const { host, channel, bind, dataDir, advance } = await setup(t);
  const f = channel("feishu", { outbound: ["text"] });
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  const file = await outboundFile(dataDir, "等待.txt");
  const d = { key: "wait-to-restore", text: "等待恢复", urgent: false, attachments: [file] };
  w.platform.disconnect();
  assert.equal((await host.deliver(d)).reason, "queued");
  assert(!f.platform.sent().some(item => item.message.text.includes(d.text)));
  advance(50);
  await w.platform.reconnect();
  await host.drain();
  assert.deepEqual(w.platform.sent().at(-1)?.message.attachments, [file]);

  w.platform.disconnect();
  const expiry = { ...d, key: "wait-until-expiry", text: "等到超时" };
  assert.equal((await host.deliver(expiry)).reason, "queued");
  advance(599_999);
  await f.platform.injectText("唤醒发送队列");
  await host.drain();
  assert(!f.platform.sent().some(item => item.message.text.includes(expiry.text)));
  advance(1);
  await host.drain();
  assert.match(f.platform.sent().at(-1)!.message.text, /^等到超时/);
  const urgent = { ...d, key: "immediate-text", text: "马上送到", urgent: true };
  assert.equal((await host.deliver(urgent)).channel, "feishu");
  assert.match(f.platform.sent().at(-1)!.message.text, /^马上送到/);
});

test("降级计划和已拒绝的附件组合跨重启稳定，保留原去重 key", async t => {
  const config = { delivery: { retryBaseMs: 5 } };
  const first = await setup(t, { config });
  const f = first.channel();
  await first.bind(f.platform);
  const file = await outboundFile(first.dataDir, "超限.txt");
  const sentKeys: string[] = [];
  const send = f.adapter.send.bind(f.adapter);
  f.adapter.send = async m => {
    sentKeys.push(m.key);
    if (m.attachments?.length) return { ok: false, reason: "unsupported", detail: "附件太大" };
    if (sentKeys.length === 2) return { ok: false, reason: "network", detail: "暂时故障" };
    return send(m);
  };
  const d = { key: "restart-plan", text: "重启前尝试", urgent: false, attachments: [file] };
  assert.equal((await first.host.deliver(d)).reason, "queued");
  await first.host.stop();

  const restarted = await setup(t, { config, dataDir: first.dataDir }, 1005);
  restarted.host.register(f.adapter);
  await restarted.host.drain();
  assert.equal((await restarted.host.deliver(d)).delivered, true);
  assert.deepEqual(sentKeys, [d.key, sentKeys[1], sentKeys[1]]);
  assert.notEqual(sentKeys[1], d.key);
  assert.equal(f.platform.sent().filter(item => item.message.key === sentKeys[1]).length, 1);
});

test("带附件结果 unknown 时不降级，相同的幂等计划在文件消失后也沿用原 key", async t => {
  const { host, channel, bind, dataDir, advance } = await setup(t, { config: { delivery: { retryBaseMs: 5 } } });
  const f = channel("feishu");
  const w = channel("weixin", { outbound: ["text"] });
  await bind(w.platform);
  await bind(f.platform);
  const file = await outboundFile(dataDir, "曾经存在.txt");
  const attempts: OutboundMessage[] = [];
  f.adapter.send = async m => {
    attempts.push(m);
    return attempts.length === 1 ? { ok: false, reason: "unknown", detail: "回执丢失" }
      : { ok: false, reason: "unsupported", detail: "平台不能重建这一计划" };
  };
  const d = { key: "do-not-duplicate", text: "避免重复通知", urgent: false, attachments: [file] };
  assert.equal((await host.deliver(d)).reason, "queued");
  await rename(file.path, join(dataDir, "移动后.txt"));
  advance(5);
  await host.drain();
  assert.equal((await host.deliver(d)).reason, "uncertain");
  assert.deepEqual(attempts.map(m => [m.key, m.attachments?.[0].path]), [[d.key, file.path], [d.key, file.path]]);
  assert(!w.platform.sent().some(item => item.message.text.includes(d.text)));
});

test("unknown 默认保留待确认，urgent 换路时只试同一附件计划", async t => {
  const { host, channel, bind, dataDir } = await setup(t);
  const textOnly = channel("weixin", { outbound: ["text"] });
  const fileChannel = channel("feishu", { idempotentSend: false });
  await bind(textOnly.platform);
  await bind(fileChannel.platform);
  const file = await outboundFile(dataDir, "发送结果未知.txt");
  const d = { key: "hold-with-file", text: "未知但不降级", urgent: false, attachments: [file] };
  fileChannel.platform.failNext("unknown");
  assert.equal((await host.deliver(d)).reason, "uncertain");
  const alternative = channel("telegram");
  await bind(alternative.platform);
  fileChannel.platform.failNext("unknown");
  const urgent = { ...d, key: "urgent-with-file", preferChannel: "feishu", urgent: true };
  assert.equal((await host.deliver(urgent)).channel, "telegram");
  assert.deepEqual(alternative.platform.sent().at(-1)?.message.attachments, [file]);
  assert.equal(alternative.platform.sent().at(-1)?.message.key, urgent.key);
  assert(!textOnly.platform.sent().some(item => item.message.text.includes(d.text)));
});

test("纯文字确定不支持时试遍通道，五轮后停止，手动 retry 可再次送达", async t => {
  const { host, channel, bind, dataDir, advance, time } = await setup(t, {
    config: { delivery: { retryBaseMs: 5, retryMaxMs: 5 } },
  });
  const f = channel("feishu");
  const w = channel("weixin");
  await bind(w.platform);
  await bind(f.platform);
  const calls: string[] = [];
  let fail = true;
  for (const { adapter } of [f, w]) {
    const send = adapter.send.bind(adapter);
    adapter.send = async m => {
      if (m.key === "unsupported-text") {
        calls.push(adapter.id);
        if (fail) return { ok: false, reason: "unsupported", detail: "纯文本格式不支持" };
      }
      return send(m);
    };
  }
  const d = { key: "unsupported-text", text: "发不出去的文本", urgent: false };
  assert.equal((await host.deliver(d)).reason, "queued");
  for (let i = 0; i < 4; i++) { advance(5); await host.drain(); }
  assert.equal((await host.deliver(d)).reason, "failed");
  assert.deepEqual(calls, ["feishu", "weixin", "feishu", "weixin", "feishu", "weixin", "feishu", "weixin", "feishu", "weixin"]);
  const store = new Store(dataDir);
  t.after(() => store.close());
  const row = store.queue().find(item => item.key === d.key);
  assert.equal(row?.state, "failed");
  assert.match(row!.detail!, /unsupported.*5 轮/);
  assert.match(host.status().find(state => state.id === "weixin")!.lastFailure!, /5 轮/);
  advance(86400);
  await host.drain();
  assert.equal(calls.length, 10);
  fail = false;
  assert(store.retry(d.key, time()));
  await host.drain();
  assert.equal((await host.deliver(d)).delivered, true);
  assert.equal(calls.length, 11);
});

test("挂起的 agentmsg 只阻塞一个会话的一类消息，drain 有限等候且 stop 返回", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const handed: string[] = [];
  let service: PaAgentmsg | undefined;
  const { host, channel, bind, dataDir } = await setup(t, { agentmsg: () => service });
  const f = channel("feishu");
  const w = channel("weixin");
  await bind(f.platform);
  await bind(w.platform);
  service = agentmsg({
    async userMessage(m) {
      if (m.text === "永远等不到") { entered.resolve(); return new Promise(() => {}); }
      handed.push(m.text);
      return { accepted: true, duplicate: false };
    },
    async userAction(a) { handed.push(a.buttonId); return { accepted: true, duplicate: false }; },
  });
  const blocked = await f.platform.injectText("永远等不到");
  await entered.promise;
  await f.platform.injectText("仍然同一道");
  await f.platform.injectText("同通道另一会话", { conversation: "room-b" });
  await w.platform.injectText("另一通道第一条");
  await w.platform.injectText("另一通道第二条");
  await host.deliver({ key: "works-during-block", text: "另一类消息", urgent: false, preferChannel: "feishu", buttons: [{ id: "点击仍行", label: "好" }] });
  const card = f.platform.sent().at(-1)!;
  await f.platform.clickButton(card.messageId, card.message.buttons![0].id);
  await host.drain({ timeoutMs: 30 });
  assert(handed.includes("点击仍行") && handed.includes("同通道另一会话"));
  assert.deepEqual(handed.filter(text => text.startsWith("另一通道")), ["另一通道第一条", "另一通道第二条"]);
  assert(!handed.includes("仍然同一道"));
  await host.stop();
  const store = new Store(dataDir);
  t.after(() => store.close());
  assert(store.get("SELECT 1 FROM inbox WHERE id=? AND state='pending' AND handedAt IS NOT NULL", blocked));
});

test("转写超时后无转写继续入站，同会话文字审批先处理且不会转投", { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const { host, channel, bind, messages } = await setup(t, {
    config: { voice: { transcribeTimeoutMs: 25 } },
    transcriber: () => ({ async transcribe() { entered.resolve(); return new Promise(() => {}); } }),
  });
  const { platform } = channel();
  await bind(platform);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const approval = host.requestApproval({ toolName: "mail" });
  await host.drain();
  const voice = await platform.injectVoice();
  await entered.promise;
  await platform.injectText("语音之后的普通消息");
  await platform.injectText("同意");
  assert.equal(await approval, "allowed-once");
  assert(!messages.some(m => m.id === voice || m.text === "语音之后的普通消息"));
  t.mock.timers.tick(24);
  await Promise.resolve();
  assert(!messages.some(m => m.id === voice));
  t.mock.timers.tick(1);
  await host.drain();
  const admitted = messages.find(m => m.id === voice);
  assert.equal(admitted?.text, "");
  assert.equal(admitted?.attachments?.[0].transcript, undefined);
  assert.equal(messages.at(-1)?.text, "语音之后的普通消息");
  assert(!messages.some(m => m.text === "同意"));
});

test("配置的附件等待期限跨重启保持原到期时间", async t => {
  const config = { delivery: { attachmentWaitMs: 17 } };
  const before = await setup(t, { config });
  const text = before.channel("feishu", { outbound: ["text"] });
  const files = before.channel("weixin");
  await before.bind(text.platform);
  await before.bind(files.platform);
  files.platform.disconnect();
  const file = await outboundFile(before.dataDir, "暂等.txt");
  const d = { key: "persist-deadline", text: "期限到了再通知", attachments: [file], urgent: false };
  assert.equal((await before.host.deliver(d)).reason, "queued");
  await before.host.stop();

  const after = await setup(t, { config, dataDir: before.dataDir }, 1016);
  after.host.register(files.adapter);
  after.host.register(text.adapter);
  await after.host.drain();
  assert(!text.platform.sent().some(item => item.message.text.startsWith(d.text)));
  after.advance(1);
  await after.host.drain();
  assert.match(text.platform.sent().at(-1)!.message.text, /^期限到了再通知/);
});

for (const reason of ["unknown", "rate-limited"] as const) {
  test(`同会话八条并发时连续两条 ${reason} 原路重试，其余即时排队且保序`, { timeout: 5000 }, async t => {
    const { host, channel, bind, advance } = await setup(t);
    const f = channel("feishu");
    const alternate = channel("weixin");
    await bind(alternate.platform);
    await bind(f.platform);
    const keys = Array.from({ length: 8 }, (_, i) => `ordered-${i + 1}`);
    const firstLeg = Promise.withResolvers<void>();
    const failFirst = Promise.withResolvers<SendResult>();
    const finishUrgent = Promise.withResolvers<void>();
    const original = f.adapter.send.bind(f.adapter);
    const attempts: string[] = [];
    const failure: SendResult = reason === "unknown"
      ? { ok: false, reason, detail: "结果未知" }
      : { ok: false, reason, detail: "限速", retryAfterMs: 2000 };
    f.adapter.send = async m => {
      if (m.key === "urgent-between") await finishUrgent.promise;
      if (!keys.includes(m.key)) return original(m);
      const alreadyTried = attempts.includes(m.key);
      attempts.push(m.key);
      if (m.key === keys[0] && !alreadyTried) { firstLeg.resolve(); return failFirst.promise; }
      if (m.key === keys[1] && !alreadyTried) return failure;
      return original(m);
    };
    const deliver = (key: string) => host.deliver({ key, text: key, urgent: false, preferChannel: "feishu" });
    const first = deliver(keys[0]);
    await firstLeg.promise;
    const others = keys.slice(1).map(deliver);
    const urgent = host.deliver({ key: "urgent-between", text: "紧急", urgent: true, preferChannel: "feishu" });
    failFirst.resolve(failure);
    assert((await Promise.all([first, ...others])).every(result => result.reason === "queued"));
    finishUrgent.resolve();
    assert.equal((await urgent).delivered, true);
    assert.deepEqual(attempts, [keys[0]]);
    assert(!alternate.platform.sent().some(item => keys.includes(item.message.key)));
    advance(1999);
    await host.drain();
    assert.deepEqual(attempts, [keys[0]]);
    advance(1);
    await host.drain();
    assert.deepEqual(attempts, [keys[0], keys[0], keys[1]]);
    advance(2000);
    await host.drain();
    assert.deepEqual(f.platform.sent().map(item => item.message.key).filter(key => keys.includes(key)), keys);
  });
}

test("就地等待跨重启保留，会话切换不会改道，达到首个失败的上限即放行", async t => {
  const config = { delivery: { orderHoldMs: 30 } };
  const first = await setup(t, { config });
  const secondChannel = first.channel("weixin");
  const f = first.channel("feishu");
  await first.bind(secondChannel.platform);
  await first.bind(f.platform);
  const original = f.adapter.send.bind(f.adapter);
  let accepted = false;
  f.adapter.send = m => m.key === "aging-head" && !accepted
    ? Promise.resolve({ ok: false, reason: "rate-limited", detail: "速率限制", retryAfterMs: 25 }) : original(m);
  assert.equal((await first.host.deliver({ key: "aging-head", text: "前一条", urgent: false })).reason, "queued");
  assert.equal((await first.host.deliver({ key: "wait-here", text: "后一条", urgent: false })).reason, "queued");
  await first.host.stop();

  const restarted = await setup(t, { config, dataDir: first.dataDir }, 1026);
  restarted.host.register(secondChannel.adapter);
  restarted.host.register(f.adapter);
  await secondChannel.platform.injectText("现在微信最近");
  await restarted.host.drain();
  assert(!f.platform.sent().some(item => item.message.key === "wait-here"));
  assert(!secondChannel.platform.sent().some(item => item.message.key === "wait-here"));
  restarted.advance(4);
  await restarted.host.drain();
  assert.equal(f.platform.sent().at(-1)?.message.key, "wait-here");
  assert(!f.platform.sent().some(item => item.message.key === "aging-head"));
  accepted = true;
  restarted.advance(21);
  await restarted.host.drain();
  assert.equal(f.platform.sent().at(-1)?.message.key, "aging-head");
});

test("有序等待上限到期会唤醒队列，orderHoldMs 为零时可直接通过", { timeout: 5000 }, async t => {
  const { host, channel, bind } = await setup(t, { now: Date.now, config: { delivery: { orderHoldMs: 40 } } });
  const { adapter, platform } = channel();
  await bind(platform);
  const send = adapter.send.bind(adapter);
  const released = Promise.withResolvers<void>();
  adapter.send = async m => {
    if (m.key === "timer-head") return { ok: false, reason: "rate-limited", detail: "速率限制", retryAfterMs: 2000 };
    const result = await send(m);
    if (m.key === "timer-follow") released.resolve();
    return result;
  };
  assert.equal((await host.deliver({ key: "timer-head", text: "头", urgent: false })).reason, "queued");
  assert.equal((await host.deliver({ key: "timer-follow", text: "后", urgent: false })).reason, "queued");
  await released.promise;
  assert.equal(platform.sent().at(-1)?.message.key, "timer-follow");
  const disabled = await setup(t, { config: { delivery: { orderHoldMs: 0 } } });
  const normal = disabled.channel();
  await disabled.bind(normal.platform);
  normal.platform.failNext("rate-limited");
  await disabled.host.deliver({ key: "disabled-head", text: "头", urgent: false });
  assert.equal((await disabled.host.deliver({ key: "disabled-follow", text: "后", urgent: false })).delivered, true);
});

test("有序等待放行 urgent、配对、其他会话和已有编辑，未展示的流式预览让位", { timeout: 5000 }, async t => {
  const { host, channel, bind, advance } = await setup(t, { config: { relay: { streamFirstMs: 2, streamEveryMs: 2 } } });
  const { adapter, platform } = channel();
  await bind(platform);
  const user = await platform.injectText("可编辑的预览");
  const elsewhere = await platform.injectText("另一个会话", { conversation: "other" });
  host.relay.begin({ turnId: "already-streamed", messageIds: [user] });
  host.relay.delta("already-streamed", "先发出");
  advance(2);
  for (let i = 0; i < 30 && !platform.sent().some(item => item.message.partial); i++) await delay(2);
  assert(platform.sent().some(item => item.message.partial));
  const original = adapter.send.bind(adapter);
  let accepted = false;
  adapter.send = m => m.key === "hold-this-lane" && !accepted
    ? Promise.resolve({ ok: false, reason: "rate-limited", detail: "速率限制", retryAfterMs: 2000 }) : original(m);
  assert.equal((await host.deliver({ key: "hold-this-lane", text: "前一条", urgent: false, inReplyTo: user })).reason, "queued");
  assert.equal((await host.deliver({ key: "urgent-exempt", text: "紧急", urgent: true, inReplyTo: user })).delivered, true);
  assert.equal((await host.deliver({ key: "other-exempt", text: "别处", urgent: false, inReplyTo: elsewhere })).delivered, true);
  await platform.injectText("配对", { senderId: "visitor", conversation: "dm" });
  await host.drain();
  assert(platform.sent().some(item => item.message.key.startsWith("pair:code:") && item.message.conversation === "dm"));
  await host.relay.end("already-streamed", "定稿，以编辑发出");
  assert(platform.edits().some(item => item.message.text === "定稿，以编辑发出"));
  host.relay.begin({ turnId: "blocked-stream", messageIds: [user] });
  host.relay.delta("blocked-stream", "不要越过");
  advance(2);
  await delay(8);
  await host.relay.end("blocked-stream", "等前一条的最终文本");
  assert(!platform.sent().some(item => item.message.key.startsWith("relay:blocked-stream")));
  accepted = true;
  advance(1998);
  await host.drain();
  assert.deepEqual(platform.sent().slice(-2).map(item => item.message.key), ["hold-this-lane", "relay:blocked-stream"]);
});

test("非幂等 unknown 和会改道的 network、auth 不产生会话等待", async t => {
  const { host, channel, bind } = await setup(t);
  const alternate = channel("weixin");
  const { platform, adapter } = channel("feishu", { idempotentSend: false });
  await bind(alternate.platform);
  await bind(platform);
  const send = adapter.send.bind(adapter);
  adapter.send = m => ["unknown", "network", "auth"].includes(m.key)
    ? Promise.resolve({ ok: false, reason: m.key as "unknown" | "network" | "auth", detail: "模拟平台失败" })
    : send(m);
  const deliver = (key: string) => host.deliver({ key, text: key, urgent: false, preferChannel: "feishu" });
  assert.equal((await deliver("unknown")).reason, "uncertain");
  assert.equal((await deliver("after-uncertain")).channel, "feishu");
  assert.equal((await deliver("network")).channel, "weixin");
  assert.equal((await deliver("after-network")).channel, "feishu");
  assert.equal((await deliver("auth")).channel, "weixin");
  assert.equal((await deliver("after-auth")).channel, "feishu");
});

test("长回复后段继承整段顺序，已入 lane 的普通消息等待后段重试", { timeout: 5000 }, async t => {
  const { host, channel, bind, advance } = await setup(t);
  const { platform, adapter } = channel("feishu", { maxTextLength: 50 });
  await bind(platform);
  const user = await platform.injectText("要一段长回复");
  const firstLeg = Promise.withResolvers<void>();
  const allowFirst = Promise.withResolvers<void>();
  const send = adapter.send.bind(adapter);
  let stalled = false;
  const root = "relay:long-order";
  adapter.send = async m => {
    if (m.key === root) { firstLeg.resolve(); await allowFirst.promise; }
    if (m.key === root + ":rest:1" && !stalled) {
      stalled = true;
      return { ok: false, reason: "rate-limited", detail: "速率限制", retryAfterMs: 20 };
    }
    return send(m);
  };
  host.relay.begin({ turnId: "long-order", messageIds: [user] });
  const text = "回复段落，需要一起发送。\n\n".repeat(18);
  const complete = host.relay.end("long-order", text);
  await firstLeg.promise;
  const follows = host.deliver({ key: "after-long", text: "后来一条", urgent: false, inReplyTo: user });
  allowFirst.resolve();
  await complete;
  assert.equal((await follows).reason, "queued");
  await host.drain();
  assert(platform.sent().some(item => item.message.key === root));
  assert(!platform.sent().some(item => item.message.key === "after-long"));
  advance(20);
  await host.drain();
  assert.equal(platform.sent().filter(item => item.message.key.startsWith(root)).map(item => item.message.text).join(""), text);
  assert.equal(platform.sent().at(-1)?.message.key, "after-long");
});

test("审批标题优先显式标题和人话首行，超长保留完整理由，机器理由用退路", async t => {
  const { host, channel, bind } = await setup(t);
  const { platform } = channel();
  await bind(platform);
  const long = "请确认这一条需要主人同意的长理由".repeat(4);
  const samples = [
    { request: { toolName: "live_mail", title: "发给老王", reason: "发给老王\n附件已经核对" }, title: "发给老王", body: "附件已经核对" },
    { request: { toolName: "live_mail", reason: "给老王发邮件\n附件已经核对" }, title: "给老王发邮件", body: "附件已经核对" },
    { request: { toolName: "live_mail", reason: long + "\n下一行" }, title: [...long].slice(0, 40).join("") + "…", body: long + "\n下一行" },
    { request: { toolName: "live_mail", title: "使用 live_mail", reason: "需要调用 live_mail 发送邮件" }, title: "要做一步需要你同意的操作", body: "需要调用 live_mail 发送邮件" },
    { request: { toolName: "bash", reason: "Approval required" }, title: "要运行一条命令，可以吗？", body: "Approval required" },
    { request: { toolName: "write", fileName: "计划.txt" }, title: "要写入「计划.txt」，可以吗？", body: "" },
    { request: { toolName: "edit", fileName: "计划.txt" }, title: "要修改「计划.txt」，可以吗？", body: "" },
    { request: { toolName: "web_fetch" }, title: "要打开网页并读取内容，可以吗？", body: "" },
  ];
  for (const { request, title, body } of samples) {
    const cancel = new AbortController();
    const outcome = host.requestApproval({ ...request, signal: cancel.signal });
    await host.drain();
    const card = platform.sent().at(-1)!.message;
    assert.equal(card.presentation?.title, title);
    const paragraphs = [title, body, `工具：${request.toolName}`, "30 分钟内没回的话，我就先不做。"].filter(Boolean);
    assert.equal(card.text, paragraphs.join("\n\n"));
    cancel.abort();
    assert.equal(await outcome, "cancelled");
  }
});

test("compact 隐去工具名，文字应答的结果卡沿用标题，超时短消息只出现一次标题", async t => {
  const { host, channel, bind, advance } = await setup(t, { config: { approval: { style: "compact" } } });
  const { platform, adapter } = channel();
  await bind(platform);
  const title = "发送月底账单";
  const approved = host.requestApproval({ toolName: "live_mail", reason: title });
  await host.drain();
  const card = platform.sent().at(-1)!;
  assert.equal(card.message.text, title + "\n\n30 分钟内没回的话，我就先不做。");
  await platform.injectText("同意", { replyTo: card.messageId });
  assert.equal(await approved, "allowed-once");
  await host.drain();
  const edited = platform.edits().at(-1)!.message;
  assert.equal(edited.presentation?.title, `已同意：${title}`);
  assert.equal(edited.text.split("\n\n")[0], edited.presentation?.title);
  assert.equal(edited.text.split(title).length, 2);
  adapter.edit = async () => ({ ok: false, reason: "unsupported", detail: "不支持编辑" });
  const timeout = host.requestApproval({ toolName: "live_mail", reason: title, timeoutMs: 20 });
  await host.drain();
  advance(20);
  await host.drain();
  assert.equal(await timeout, "rejected");
  const notice = platform.sent().at(-1)!.message.text;
  assert.match(notice, /没回，我就先不做了/);
  assert.equal(notice.split(title).length, 2);
});

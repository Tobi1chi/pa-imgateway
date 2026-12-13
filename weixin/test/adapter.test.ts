import assert from "node:assert/strict";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createWeixinAdapter, type ChannelAdapter } from "../src/index.ts";
import { acquireLock } from "../src/state.ts";
import { createSink, fakeBackend, fixtureDir, sampleMessage, until } from "./fake-backend.ts";

function defer() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function start(t: Parameters<typeof fixtureDir>[0], adapters?: ChannelAdapter[]) {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  let updates: object[] = [{ ret: 0, msgs: [sampleMessage("10", "你好")], get_updates_buf: "first" }];
  backend.on("getupdates", () => updates.shift() ?? { ret: 0 });
  const adapter = createWeixinAdapter({ dataDir, config: backend.config });
  adapters?.push(adapter);
  t.after(() => adapter.stop());
  return { backend, adapter, dataDir, queue: (update: object) => updates.push(update) };
}

test("单轮询锁、无账号待命、自动登录和更换账号，stop 后可 start", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  const config = { ...backend.config, staleRetryMs: 5_000 };
  const adapter = createWeixinAdapter({ dataDir, config });
  const other = createWeixinAdapter({ dataDir, config });
  t.after(async () => { await adapter.stop(); await other.stop(); });
  const events = createSink();
  await adapter.start(events.sink);
  assert.deepEqual(events.states.map((item) => item.status), ["needs-login"]);
  const second = createSink();
  await other.start(second.sink);
  assert.equal(second.states[0]?.status, "failed");
  assert.match(second.states[0].detail ?? "", /锁/);
  backend.login(dataDir, "first-account");
  await until(() => events.states.at(-1)?.status === "connected");
  assert.deepEqual(events.states.map((item) => item.status), ["needs-login", "connected"]);
  await adapter.stop();
  await until(() => second.states.at(-1)?.status === "connected");
  assert.deepEqual(second.states.map(({ status }) => status), ["failed", "connected"]);
});

test("等待轮询锁只报一次失败且可停止，数据库打不开时直接退出", async (t) => {
  const dataDir = fixtureDir(t);
  const adapter = createWeixinAdapter({ dataDir, config: { accountPollMs: 10 } });
  t.after(() => adapter.stop());
  const events = createSink();
  const unlock = acquireLock(dataDir);
  try {
    await adapter.start(events.sink);
    await wait(125);
    assert.deepEqual(events.states.map(({ status }) => status), ["failed"]);
    await adapter.stop();
  } finally {
    unlock();
  }
  mkdirSync(join(dataDir, "pa-imgateway", "weixin", "state.db"));
  await wait(75);
  assert.equal(events.states.length, 1);
  const failedDb = createSink();
  await adapter.start(failedDb.sink);
  await wait(125);
  assert.equal(failedDb.states.length, 1);
  assert.match(failedDb.states[0].detail ?? "", /数据库/);
  acquireLock(dataDir)();
});

test("空轮询指数退避，收到消息或长轮询后归零，stop 可打断", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  const timestamps: number[] = [];
  let longEnd = 0;
  backend.on("getupdates", async () => {
    timestamps.push(performance.now());
    if (timestamps.length === 3) return { msgs: [sampleMessage("1", "收到")] };
    if (timestamps.length === 6) {
      await wait(1_025);
      longEnd = performance.now();
    }
    return { msgs: [] };
  });
  const adapter = createWeixinAdapter({ dataDir, config: { ...backend.config, reconnectBaseMs: 60 } });
  t.after(() => adapter.stop());
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => timestamps.length >= 9);
  const gap = (a: number, b: number) => timestamps[b - 1] - timestamps[a - 1];
  assert.ok(gap(1, 2) >= 55 && gap(2, 3) >= 115);
  assert.equal(events.messages.length, 1);
  assert.ok(gap(4, 5) >= 55 && gap(4, 5) < 115 && gap(5, 6) >= 115);
  assert.ok(timestamps[6] - longEnd < 115);
  assert.ok(gap(7, 8) >= 55 && gap(7, 8) < 115 && gap(8, 9) >= 115);
  const beforeStop = performance.now();
  await adapter.stop();
  assert.ok(performance.now() - beforeStop < 200);
  await wait(255);
  assert.equal(timestamps.length, 9);
});

test("失败后退避并在账号或凭证变化时恢复，取消长轮询和通知停止", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir, "first-account", "fixture-old-credential");
  const adapter = createWeixinAdapter({ dataDir, config: { ...backend.config, staleRetryMs: 10_000 } });
  t.after(() => adapter.stop());
  const events = createSink();
  let updateCount = 0;
  let close = false;
  backend.on("getupdates", (call, res) => {
    if (call.headers.authorization === "Bearer fixture-old-credential") return ++updateCount === 1 ?
      { ret: -2 } : updateCount === 2 ? { ret: 0, get_updates_buf: "old-cursor" } : { errcode: -14 };
    res.on("close", () => { close = true; });
    return;
  });
  await adapter.start(events.sink);
  await until(() => events.states.map((item) => item.status).includes("needs-login"));
  assert.deepEqual(events.states.map((item) => item.status), ["reconnecting", "connected", "needs-login"]);
  const sent = await adapter.send({ key: "stale", conversation: "alice", text: "你好" });
  assert.ok(!sent.ok && sent.reason === "auth");
  assert.equal(backend.seen("sendmessage").length, 0);
  backend.login(dataDir, "second-account", "fixture-new-credential");
  await until(() => backend.seen("getupdates").length === 4);
  assert.equal(backend.seen("getupdates").at(-1)?.body.get_updates_buf, "");
  await adapter.stop();
  await until(() => close);
  assert.equal(backend.seen("msg/notifystart").length, 2);
  assert.equal(backend.seen("msg/notifystop").length, 2);
  assert.ok(backend.seen("msg/notifystart").every((call) =>
    call.body.base_info.channel_version === "3.0.0/pa-weixin-0.1.0" &&
    call.body.base_info.bot_agent === "PA-Weixin/0.1.0 DSH/0.2.2-rc.5"));
  assert.equal((await adapter.send({ key: "stopped", conversation: "alice", text: "你好" })).ok, false);
  await adapter.stop();
  const restart = createSink();
  backend.on("getupdates", () => ({ ret: 0 }));
  await adapter.start(restart.sink);
  await until(() => restart.states[0]?.status === "connected");
});

test("存游标并保留未投递原文，重启先投完，再请求下一批且无损去重", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  const adapter = createWeixinAdapter({ dataDir, config: backend.config });
  t.after(() => adapter.stop());
  const first = defer();
  let retries = 0;
  const msgId = "18446744073709551615";
  const batch = JSON.stringify({ ret: 0, msgs: [sampleMessage(msgId, "前两条"),
    sampleMessage("23", "第二条"), sampleMessage("24", "自己的回声", { message_type: 2 }),
    sampleMessage("25", "已删除", { delete_time_ms: 1 }),
    sampleMessage("26", "群消息", { group_id: "test-group" })],
  get_updates_buf: "durable" }).replace('"' + msgId + '"', msgId);
  backend.on("getupdates", () => batch);
  const delivered: string[] = [];
  await adapter.start(createSink({ async message(message) {
    delivered.push(message.id);
    if (++retries === 1) throw new Error("sink temporarily unavailable");
    await first.promise;
  } }).sink);
  await until(() => retries === 2);
  assert.deepEqual(delivered, [`weixin:test-bot:${msgId}`, `weixin:test-bot:${msgId}`]);
  assert.equal(backend.seen("getupdates").length, 1);
  assert.equal(statSync(join(dataDir, "pa-imgateway", "weixin", "state.db")).mode & 0o777, 0o600);
  await adapter.stop();
  first.resolve();
  const recovered = createSink();
  let resume = false;
  backend.on("getupdates", () => {
    resume = true;
    return batch;
  });
  await adapter.start(recovered.sink);
  await until(() => resume && backend.seen("getupdates").length >= 3);
  assert.deepEqual(recovered.messages.map(({ text }) => text), ["前两条", "第二条", "群消息"]);
  assert.equal(recovered.messages[2].conversation, "group:test-group");
  assert.equal(recovered.messages[2].isGroup, true);
  assert.equal(backend.seen("getupdates")[1].body.get_updates_buf, "durable");
});

test("文字拆条、并发同 key 共用结果、续发跳过已确认条，client_id 不变", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  let delivered = false;
  backend.on("getupdates", () => delivered ? { ret: 0 } :
    (delivered = true, { msgs: [sampleMessage("1", "你好")] }));
  const adapter = createWeixinAdapter({ dataDir, config: { ...backend.config, maxTextLength: 8, partIntervalMs: 5 } });
  t.after(() => adapter.stop());
  const events = createSink();
  await adapter.start(events.sink);
  const noWindow = await adapter.send({ key: "missing", conversation: "nobody", text: "你好" });
  assert.ok(!noWindow.ok && noWindow.reason === "window-closed");
  await until(() => events.messages.length === 1);
  backend.on("sendmessage", (_, res) => {
    const count = backend.seen("sendmessage").length;
    if (count === 2) { res.end("bad json"); return; }
    return count === 1 ? '{"ret":0,"message_id":18446744073709551614}' : { ret: 0, message_id: "third" };
  });
  const draft = { key: "multi", conversation: "alice", text: "😀😀😀😀😀😀😀😀继续" };
  const a = adapter.send(draft);
  const b = adapter.send(draft);
  assert.equal(a, b);
  assert.ok(!(await a).ok);
  assert.equal(backend.seen("sendmessage").length, 2);
  const result = await adapter.send(draft);
  assert.deepEqual(result, { ok: true, messageIds: ["18446744073709551614", "third"] });
  assert.deepEqual(await adapter.send(draft), result);
  const requests = backend.seen("sendmessage");
  assert.equal(requests.length, 3);
  assert.equal(requests[0].body.msg.item_list[0].text_item.text, "😀".repeat(8));
  assert.match(requests[1].body.msg.client_id, /^pa-weixin-[0-9a-f]{32}$/);
  assert.equal(requests[1].body.msg.client_id, requests[2].body.msg.client_id);
  assert.ok(requests.every(({ body }) => body.msg.context_token === "fixture-context" && body.msg.message_state === 2));
});

test("窗口和频控冷却按会话生效，收到新消息立即恢复，429 使用 Retry-After", async (t) => {
  const { adapter, backend, queue } = await start(t);
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.messages.length === 1);
  let sequence = 0;
  backend.on("sendmessage", (_, res) => {
    switch (++sequence) {
      case 1: return { ret: -2, errmsg: "prepare failed" };
      case 2: res.writeHead(429, { "Retry-After": "2" }).end(); return;
      case 3: return { ret: 0, message_id: "ok" };
      default: return { ret: -14 };
    }
  });
  const send = (key: string) => adapter.send({ key, conversation: "alice", text: "测试" });
  const closed = await send("a");
  assert.ok(!closed.ok && closed.reason === "window-closed" && closed.retryAfterMs === 600_000);
  assert.ok(!(await send("b")).ok);
  assert.equal(backend.seen("sendmessage").length, 1);
  queue({ msgs: [sampleMessage("11", "重开窗口", { context_token: "fixture-fresh-context" })] });
  await until(() => events.messages.length === 2);
  const limited = await send("c");
  assert.ok(!limited.ok && limited.reason === "rate-limited" && limited.retryAfterMs === 2_000);
  const cooled = await send("d");
  assert.ok(!cooled.ok && cooled.reason === "rate-limited" && (cooled.retryAfterMs ?? 0) > 0);
  assert.equal(backend.seen("sendmessage").length, 2);
  queue({ msgs: [sampleMessage("12", "再发", { context_token: "fixture-next-context" })] });
  await until(() => events.messages.length === 3);
  assert.ok((await send("e")).ok);
  const auth = await send("f");
  assert.ok(!auth.ok && auth.reason === "auth");
  const noNetwork = await send("g");
  assert.ok(!noNetwork.ok && noNetwork.reason === "auth");
  assert.equal(events.states.at(-1)?.status, "needs-login");
  assert.equal(backend.seen("sendmessage").length, 4);
});

test("数字选项按组编号，无回执也可引用选择，其他会话无权选", async (t) => {
  const { adapter, backend, queue } = await start(t);
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.messages.length === 1);
  const buttons = [{ id: "yes", label: "同意" }, { id: "no", label: "拒绝" }];
  backend.on("sendmessage", () => backend.seen("sendmessage").length === 1 ? { ret: 0 } : { ret: 0, message_id: "second-id" });
  const first = await adapter.send({ key: "options:1", conversation: "alice", text: "第一组", buttons });
  assert.ok(!first.ok && first.reason === "unknown");
  const second = await adapter.send({ key: "options:2", conversation: "alice", text: "第二组", buttons });
  assert.ok(second.ok);
  const posts = backend.seen("sendmessage");
  assert.match(posts[0].body.msg.item_list[0].text_item.text, /回复数字选择：\n1\. 同意\n2\. 拒绝/);
  assert.match(posts[1].body.msg.item_list[0].text_item.text, /回复数字选择：\n3\. 同意\n4\. 拒绝/);
  queue({ msgs: [
    sampleMessage("11", "同意"),
    sampleMessage("12", "1", { from_user_id: "bob" }),
    sampleMessage("13", "选 １．", { item_list: [{ type: 1, text_item: { text: "选 １．" }, ref_msg: { svr_id: "second-id" } }] }),
    sampleMessage("14", "回复2"),
    sampleMessage("15", "1"),
    sampleMessage("16", "追问", { item_list: [{ type: 1, text_item: { text: "追问" }, ref_msg: { svr_id: "second-id" } }] }),
  ] });
  await until(() => events.actions.length === 2 && events.messages.length === 5);
  assert.deepEqual(events.actions.map(({ messageId, buttonId, key }) => [messageId, buttonId, key]),
    [["second-id", "yes", "options:2"], [posts[0].body.msg.client_id, "no", "options:1"]]);
  assert.equal(events.messages.at(-1)?.replyTo, "second-id");
  assert.match(events.messages.at(-1)?.text ?? "", /^> 第二组/);
});

test("输入状态复用 ticket、五秒内节流、到期或发送完清除", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  let supplied = false;
  backend.on("getupdates", () => supplied ? { ret: 0 } : (supplied = true, { msgs: [sampleMessage("1", "你好")] }));
  backend.on("getconfig", () => ({ ret: 0, typing_ticket: "fixture-typing" }));
  backend.on("sendmessage", () => ({ ret: 0, message_id: "ok" }));
  let now = 1_800_000_000_000;
  const adapter = createWeixinAdapter({ dataDir, config: { ...backend.config, typingTtlMs: 80 }, now: () => now });
  t.after(() => adapter.stop());
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.messages.length === 1);
  await Promise.all([adapter.typing!("alice"), adapter.typing!("alice")]);
  assert.equal(backend.seen("getconfig").length, 1);
  assert.deepEqual(backend.seen("sendtyping").map((call) => call.body.status), [1]);
  assert.ok((await adapter.send({ key: "typing", text: "完成", conversation: "alice" })).ok);
  assert.deepEqual(backend.seen("sendtyping").map((call) => call.body.status), [1, 2]);
  await adapter.typing!("alice");
  assert.equal(backend.seen("sendtyping").length, 2);
  now += 5_001;
  await adapter.typing!("alice");
  assert.ok((await adapter.send({ key: "typing", text: "完成", conversation: "alice" })).ok);
  assert.deepEqual(backend.seen("sendtyping").map((call) => call.body.status), [1, 2, 1]);
  await until(() => backend.seen("sendtyping").length === 4);
  assert.equal(backend.seen("getconfig").length, 1);
  assert.deepEqual(backend.seen("sendtyping").map((call) => call.body.status), [1, 2, 1, 2]);
});

test("上线后失效会定时再试，正文超时只返回 unknown 且不泄露服务端详情", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  let poll = 0;
  backend.on("getupdates", () => {
    if (++poll === 1) return { msgs: [sampleMessage("1", "你好")] };
    return poll === 2 ? { ret: -14 } : { ret: 0 };
  });
  const adapter = createWeixinAdapter({ dataDir, config: { ...backend.config, staleRetryMs: 40, requestTimeoutMs: 100 } });
  t.after(() => adapter.stop());
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.states.filter(({ status }) => status === "connected").length === 2);
  backend.on("sendmessage", (call, res) => {
    if (backend.seen("sendmessage").length === 1) {
      return { ret: 7, errmsg: `投递找不到会话 ${call.body.msg.to_user_id}（${call.body.msg.context_token}）` };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"ret":');
    return;
  });
  const reject = await adapter.send({ key: "reject", conversation: "alice", text: "测试" });
  assert.ok(!reject.ok && reject.reason === "unknown" && reject.detail.includes("ret=7"));
  assert.ok(reject.detail.includes("投递找不到会话 ***（***）"));
  assert.ok(!reject.detail.includes("fixture-context"));
  const timeout = await adapter.send({ key: "timeout", conversation: "alice", text: "测试" });
  assert.ok(!timeout.ok && timeout.reason === "unknown");
  await wait(10);
});

test("已答的较大编号不复用，整轮选项答完才从 1 开始", async (t) => {
  const { adapter, backend, queue } = await start(t);
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.messages.length === 1);
  backend.on("sendmessage", () => ({ ret: 0, message_id: "choice-" + backend.seen("sendmessage").length }));
  const send = (key: string) => adapter.send({ key, conversation: "alice", text: "请选择", buttons: [{ id: key, label: "选择" }] });
  assert.ok((await send("a")).ok);
  assert.ok((await send("b")).ok);
  queue({ msgs: [sampleMessage("11", "2")] });
  await until(() => events.actions.length === 1);
  assert.ok((await send("c")).ok);
  assert.match(backend.seen("sendmessage")[2].body.msg.item_list[0].text_item.text, /3\. 选择/);
  queue({ msgs: [sampleMessage("12", "1"), sampleMessage("13", "3")] });
  await until(() => events.actions.length === 3);
  assert.ok((await send("d")).ok);
  assert.match(backend.seen("sendmessage")[3].body.msg.item_list[0].text_item.text, /1\. 选择/);
});

test("数字选项的 label 和用户回复都忽略首尾空白", async (t) => {
  const { adapter, backend, queue } = await start(t);
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.messages.length === 1);
  backend.on("sendmessage", () => ({ ret: 0, message_id: "choice-label" }));
  assert.ok((await adapter.send({ key: "trim", conversation: "alice", text: "选一个",
    buttons: [{ id: "travel", label: " 去旅行  " }],
  })).ok);
  queue({ msgs: [sampleMessage("11", "  去旅行\n")] });
  await until(() => events.actions.length === 1);
  assert.equal(events.actions[0].buttonId, "travel");
  assert.equal(events.messages.length, 1);
});

test("成功发送后立刻断开假后端，连续 20 轮均返回 network", async (t) => {
  for (let round = 1; round <= 20; round++) {
    const backend = await fakeBackend(t);
    const dataDir = fixtureDir(t);
    backend.login(dataDir);
    backend.on("getupdates", () => backend.seen("getupdates").length === 1
      ? { msgs: [sampleMessage("1", "你好")] } : undefined);
    backend.on("sendmessage", () => ({ ret: 0, message_id: "m1" }));
    const adapter = createWeixinAdapter({ dataDir, config: backend.config });
    const events = createSink();
    try {
      await adapter.start(events.sink);
      await until(() => events.messages.length === 1);
      const message = { key: "online", conversation: "alice", text: "测试" };
      assert.deepEqual(await adapter.send(message), { ok: true, messageIds: ["m1"] });
      const closing = backend.close();
      const result = await adapter.send({ ...message, key: "offline" });
      await closing;
      assert.equal(result.ok ? "ok" : result.reason, "network", `第 ${round} 轮`);
      assert.equal(backend.seen("sendmessage").length, 1);
      assert.equal(backend.seen("sendmessage")[0].headers.connection, "close");
      assert.equal(backend.seen("getupdates")[0].headers.connection, "keep-alive");
    } finally {
      await adapter.stop();
    }
  }
});

test("partial 直接返回 unsupported，不发文字或附件，同 key 的完整消息仍可发", async (t) => {
  const { adapter, backend } = await start(t);
  const events = createSink();
  backend.on("sendmessage", () => ({ ret: 0, message_id: "complete" }));
  const draft = { key: "turn", conversation: "alice", text: "生成中……", partial: true };
  const beforeStart = await adapter.send(draft);
  assert.ok(!beforeStart.ok && beforeStart.reason === "unsupported");
  await adapter.start(events.sink);
  await until(() => events.messages.length === 1);
  const result = await adapter.send({
    ...draft,
    attachments: [{ kind: "file", mime: "text/plain", path: "unused.txt" }],
  });
  assert.ok(!result.ok && result.reason === "unsupported");
  assert.match(result.detail, /微信不能修改已发消息/);
  assert.equal(backend.seen("sendmessage").length, 0);
  assert.equal(backend.seen("getuploadurl").length, 0);
  assert.deepEqual(await adapter.send({
    ...draft, text: "完整回复", partial: false, topic: "turn", inThread: false, presentation: { kind: "reply" },
  }), { ok: true, messageIds: ["complete"] });
});

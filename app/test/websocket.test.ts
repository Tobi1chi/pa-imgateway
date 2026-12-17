import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { Store, type OutboundMessage } from "../src/core/index.ts";
import { eventually, fixture, type Frame } from "./fake.ts";

const out = (key: string, conversation: string, text = "你好", extra: Partial<OutboundMessage> = {}): OutboundMessage =>
  ({ key, conversation, text, presentation: { kind: "reply" }, ...extra });

async function rawSocket(url: string) {
  const ws = new WebSocket(url);
  const frames: Frame[] = [];
  ws.on("message", raw => frames.push(JSON.parse(raw.toString())));
  ws.on("error", () => {});
  const closed = once(ws, "close").then(([code]) => code as number);
  await once(ws, "open");
  return { ws, frames, closed };
}

test("没配对时报告 needs-login，连上 connected，断开 reconnecting", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  assert.equal(f.recorder.status(), "needs-login");
  const phone = await f.online();
  await eventually(() => f.recorder.status() === "connected");
  assert.equal(phone.welcome?.v, 1);
  assert.equal(phone.welcome?.seq, 0);
  assert.equal(phone.welcome?.agent?.name, "猫猫");
  await phone.disconnect();
  await eventually(() => f.recorder.status() === "reconnecting");
});

test("鉴权：hello 超时、错令牌、先发别的帧都以 4401 关闭", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const silent = await rawSocket(f.server.ws);
  assert.equal(await silent.closed, 4401);
  assert.deepEqual(silent.frames.map(x => [x.t, x.code]), [["error", "unauthorized"]]);

  const wrong = await rawSocket(f.server.ws);
  wrong.ws.send(JSON.stringify({ t: "hello", v: 1, token: "not-a-real-token", device: { id: "phone-1", name: "x", platform: "ios" }, lastSeq: 0 }));
  assert.equal(await wrong.closed, 4401);
  assert.equal(wrong.frames[0].code, "unauthorized");

  const early = await rawSocket(f.server.ws);
  early.ws.send(JSON.stringify({ t: "ack", seq: 1 }));
  assert.equal(await early.closed, 4401);

  const phone = f.phone("phone-2");
  assert.equal((await phone.pair(f.code())).status, 200);
  await assert.rejects(phone.connect({ device: { id: "phone-other", name: "x", platform: "ios" } }), { code: 4401 });
});

test("帧格式错误 4400，二进制帧 4400，协议版本不对 4426", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const garbage = await rawSocket(f.server.ws);
  garbage.ws.send("{oops");
  assert.equal(await garbage.closed, 4400);
  assert.equal(garbage.frames[0].code, "bad-frame");

  const version = await rawSocket(f.server.ws);
  version.ws.send(JSON.stringify({ t: "hello", v: 2, token: "x", device: { id: "p", name: "x", platform: "ios" }, lastSeq: 0 }));
  assert.equal(await version.closed, 4426);
  assert.equal(version.frames[0].code, "version");

  const phone = await f.online();
  phone.raw(Buffer.from([1, 2, 3]));
  await eventually(() => phone.closeCode === 4400);
  await phone.connect();
  phone.raw({ t: "message", clientId: "c1" });
  await eventually(() => phone.closeCode === 4400);
});

test("同一台手机的新连接顶掉旧连接（4409）", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  const old = phone.ws;
  assert.ok(old != null);
  const closed = once(old, "close");
  await phone.connect();
  assert.equal((await closed)[0], 4409);
  assert.equal(f.recorder.status(), "connected");
  assert.equal((await f.adapter.send(out("k1", phone.id))).ok, true);
});

test("send：不在线立刻返回 network，帧撤回，之后不补发", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = f.phone();
  assert.equal((await phone.pair(f.code())).status, 200);
  const started = Date.now();
  const result = await f.adapter.send(out("offline", phone.id));
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "network");
  assert(Date.now() - started < 100);
  await phone.connect();
  await sleep(30);
  assert(!phone.frames.some(frame => frame.key === "offline"));
  assert.equal((await f.adapter.send(out("unknown", "never-paired"))).ok, false);
});

test("send：10 秒内（测试里 300ms）确认则 ok，超时 network 并撤回", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  const ok = await f.adapter.send(out("hello-key", phone.id, "早上好"));
  assert.deepEqual(ok, { ok: true, messageIds: ["hello-key"] });
  const frame = phone.durable.get("deliver:hello-key");
  assert.ok(frame != null);
  assert.equal(frame.seq, 1);
  assert.equal(frame.kind, "reply");
  assert.equal(frame.tier, 2);
  assert(Number.isFinite(Date.parse(frame.at ?? "")));

  phone.autoAck = false;
  const started = Date.now();
  const late = await f.adapter.send(out("late-key", phone.id));
  assert(Date.now() - started >= 250);
  assert.equal(!late.ok && late.reason, "network");
  assert(phone.durable.has("deliver:late-key"));
  // Withdrawn: reconnecting from before the frame does not bring it back.
  phone.autoAck = true;
  phone.durable.clear();
  phone.lastSeq = 1;
  await phone.connect();
  await sleep(30);
  assert(!phone.durable.has("deliver:late-key"));
  // Idempotent: an acknowledged key is not sent twice; a withdrawn key is sent again.
  assert.deepEqual(await f.adapter.send(out("hello-key", phone.id)), ok);
  assert(!phone.durable.has("deliver:hello-key"));
  assert.equal((await f.adapter.send(out("late-key", phone.id))).ok, true);
  assert.equal(phone.durable.get("deliver:late-key")?.seq, 3);
});

test("补发：重连时只补 lastSeq 之后、未撤回的帧，hello.lastSeq 视为确认", async t => {
  const f = await fixture(t, { config: { ackTimeoutMs: 2_000 } });
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  phone.autoAck = false;
  const first = f.adapter.send(out("a", phone.id, "第一条"));
  const second = f.adapter.send(out("b", phone.id, "第二条"));
  await eventually(() => phone.durable.has("deliver:b"));
  await phone.disconnect();
  phone.lastSeq = 1;
  const before = phone.frames.length;
  phone.autoAck = true;
  const welcome = await phone.connect();
  assert.equal(welcome.seq, 2);
  assert.deepEqual(await first, { ok: true, messageIds: ["a"] });
  assert.deepEqual(await second, { ok: true, messageIds: ["b"] });
  const replayed = phone.frames.slice(before).filter(frame => frame.t === "deliver").map(frame => [frame.key, frame.seq]);
  assert.deepEqual(replayed, [["b", 2]]);
  const welcomeIndex = phone.frames.findIndex((frame, i) => i >= before && frame.t === "welcome");
  assert(welcomeIndex < phone.frames.findIndex((frame, i) => i >= before && frame.t === "deliver"));
});

test("累计确认：ack n 删掉 n 及以前的帧并完成对应 send", async t => {
  const f = await fixture(t, { config: { ackTimeoutMs: 2_000 } });
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  phone.autoAck = false;
  const sends = ["a", "b", "c"].map(key => f.adapter.send(out(key, phone.id)));
  await eventually(() => phone.durable.has("deliver:c"));
  const store = new Store(f.stateDir);
  t.after(() => store.close());
  assert.deepEqual(store.frames(phone.id, 0).map(row => row.seq), [1, 2, 3]);
  phone.raw({ t: "ack", seq: 2 });
  assert.deepEqual(await sends[0], { ok: true, messageIds: ["a"] });
  assert.deepEqual(await sends[1], { ok: true, messageIds: ["b"] });
  await eventually(() => store.frames(phone.id, 0).length === 1);
  assert.deepEqual(store.frames(phone.id, 0).map(row => row.seq), [3]);
  phone.raw({ t: "ack", seq: 99 });
  assert.deepEqual(await sends[2], { ok: true, messageIds: ["c"] });
  assert.equal(store.device(phone.id)?.acked, 3);
  assert.equal(store.frames(phone.id, 0).length, 0);
});

test("手机丢失状态后 lastSeq 比主机大，新序号仍然继续增长", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = f.phone();
  await phone.pair(f.code());
  phone.lastSeq = 40;
  const welcome = await phone.connect();
  assert.equal(welcome.seq, 40);
  await f.adapter.send(out("next", phone.id));
  assert.equal(phone.durable.get("deliver:next")?.seq, 41);
});

test("入站 message：字段、accepted、重复 clientId 只交一次、拒收后可重投", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  const clientId = phone.message("帮我看看明天的天气", { replyTo: "k-earlier" });
  await eventually(() => phone.accepted.has(clientId));
  const m = f.recorder.messages[0];
  assert.equal(m.id, `app:local:${phone.id}:${clientId}`);
  assert.equal(m.channel, "app");
  assert.equal(m.account, "local");
  assert.equal(m.conversation, phone.id);
  assert.deepEqual(m.sender, { id: phone.id, name: "测试手机" });
  assert.equal(m.replyTo, "k-earlier");
  assert.equal(m.isGroup, false);
  phone.resend(clientId, { t: "message", clientId, text: "帮我看看明天的天气" });
  await eventually(() => phone.frames.filter(x => x.t === "accepted" && x.clientId === clientId).length === 2);
  assert.equal(phone.frames.findLast(x => x.t === "accepted")?.duplicate, true);
  assert.equal(f.recorder.messages.length, 1);

  f.recorder.reject(true);
  const refused = phone.message("先被拒");
  await sleep(50);
  assert(!phone.accepted.has(refused));
  f.recorder.reject(false);
  await phone.disconnect();
  await phone.connect();
  await eventually(() => phone.accepted.has(refused));
  assert.equal(f.recorder.messages.at(-1)?.text, "先被拒");
});

test("话题：手机带 topic 回话时，threadId 指向这个话题的第一条消息", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  await f.adapter.send(out("trip-1", phone.id, "订好了", { topic: "旅行" }));
  assert.equal(phone.durable.get("deliver:trip-1")?.topic, "旅行");
  const id = phone.message("几点出发？", { topic: "旅行" });
  await eventually(() => phone.accepted.has(id));
  assert.equal(f.recorder.messages[0].threadId, "trip-1");
});

test("审批：approval 帧、按钮 action、approval-state 和 badge", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  const buttons = [{ id: "tok12345.allow", label: "同意", style: "primary" as const }, { id: "tok12345.reject", label: "不同意", style: "danger" as const }];
  const result = await f.adapter.send({
    key: "approval:a1", conversation: phone.id, text: "替你回复示例邮件\n\n工具：mail.send\n\n30 分钟内没回的话，我就先不做。",
    buttons, presentation: { kind: "approval", title: "替你回复示例邮件", tone: "warning" },
  });
  assert.deepEqual(result, { ok: true, messageIds: ["approval:a1"] });
  const card = phone.durable.get("approval:approval:a1");
  assert.ok(card != null);
  assert.equal(card.title, "替你回复示例邮件");
  assert.deepEqual(card.buttons, buttons);
  await eventually(() => phone.frames.findLast(x => x.t === "badge")?.waiting === 1);

  const clientId = phone.action("approval:a1", "tok12345.allow");
  await eventually(() => phone.accepted.has(clientId));
  const action = f.recorder.actions[0];
  assert.equal(action.messageId, "approval:a1");
  assert.equal(action.buttonId, "tok12345.allow");
  assert.equal(action.senderId, phone.id);
  await eventually(() => phone.durable.get("approval-state:approval:a1")?.state === "approved");
  await eventually(() => phone.frames.findLast(x => x.t === "badge")?.waiting === 0);

  await f.adapter.send({
    key: "approval:a2", conversation: phone.id, text: "删除示例文件", buttons, presentation: { kind: "approval", title: "删除示例文件" },
  });
  const timeout = await f.adapter.send({
    key: 'approval:a2:result:["app","local","phone-1","approval:a2"]', conversation: phone.id,
    text: "⌛ 等了 30 分钟没回，我就先不做了\n\n删除示例文件", presentation: { kind: "notice", tone: "neutral" },
  });
  assert(timeout.ok);
  assert.equal(phone.durable.get("approval-state:approval:a2")?.state, "expired");
  assert.equal(phone.durable.get(`deliver:${timeout.messageIds[0]}`)?.kind, "notice");
});

test("typing 发 status 帧，过一会儿或回复时清掉", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  await (f.adapter.typing ?? assert.fail("Expected f.adapter.typing")).bind(f.adapter)(phone.id);
  await eventually(() => phone.frames.some(x => x.t === "status" && x.typing === true));
  await f.adapter.send(out("r", phone.id));
  assert(phone.frames.some(x => x.t === "status" && x.typing === false));
});

test("心跳：主机回 pong，安静太久发 ping，60 秒（测试里缩短）无响应断开", async t => {
  const f = await fixture(t, { config: { pingAfterMs: 60, deadAfterMs: 400 } });
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  phone.raw({ t: "ping", ts: 123 });
  await eventually(() => phone.frames.some(x => x.t === "pong" && x.ts === 123));
  await eventually(() => phone.frames.some(x => x.t === "ping"));
  assert.equal(phone.closeCode, undefined, "回 pong 的手机不应被断开");
  phone.answerPings = false;
  await eventually(() => phone.closeCode !== undefined, "不回应的连接应被断开", 2_000);
  await eventually(() => f.recorder.status() === "reconnecting");
});

test("解除配对：在线连接 4401，旧令牌失效，网关解绑", async t => {
  const unbound: string[] = [];
  const f = await fixture(t, { binder: { bind: () => true, unbind: id => { unbound.push(id); return true; } } });
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  assert(await f.adapter.revoke(phone.id));
  await eventually(() => phone.closeCode === 4401);
  assert.equal(phone.frames.findLast(x => x.t === "error")?.code, "unauthorized");
  assert.deepEqual(unbound, [phone.id]);
  await assert.rejects(phone.connect(), { code: 4401 });
  assert.equal(f.recorder.status(), "needs-login");
});

test("命令行在别的进程里删掉设备，运行中的连接几秒内被关掉", async t => {
  const f = await fixture(t, { config: { pingAfterMs: 100 } });
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  const store = new Store(f.stateDir);
  store.removeDevice(phone.id);
  store.close();
  await eventually(() => phone.closeCode === 4401);
});

test("stop 关闭所有连接，之后不再回调", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  const states = f.recorder.states.length;
  await f.adapter.stop();
  await eventually(() => phone.closeCode === 1001);
  assert.equal(f.server.openSockets(), 0);
  assert.equal(f.server.routes(), 0);
  assert.equal(f.recorder.states.length, states);
  const result = await f.adapter.send(out("after", phone.id));
  assert.equal(!result.ok && result.reason, "network");
});

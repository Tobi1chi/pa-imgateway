import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { channel } from "node:diagnostics_channel";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { Context } from "@deepseek-ai/cordis";
import type { ChannelHost } from "@pa-imgateway/core";
import { installImSend } from "../src/im-send.ts";

const main = SessionId("pa-main");
function harness(bound = false) {
  const seen = { receipts: 0, reminders: 0, sends: 0 };
  const notices: string[] = [];
  let failures = 0;
  const child = { status: "running", session: { header: { parentSession: main, origin: "subagent" } } };
  type Emit = (session: {id: string}, event: {type: string; data: object}) => void;
  let event!: Emit;
  let send!: (input: {text:string;to?:string;progress?:boolean}, ctx: {agent: {session: {id: string}}}) => Promise<string>;
  const services = new Map<string, unknown>([
    ["paFork", { isInherited: () => true, info: () => ({ rootId: main }) }],
    ["paAgentmsg", { imSend() { seen.receipts++; return { key: "local" }; },
      isVoiceBranch: (agent: { session: { id: string } }) => agent.session.id === "call" }],
  ]);
  const ctx = {
    get: (name: string) => services.get(name),
    on(name: string, cb: Emit) { if (name === "session/event") event = cb; },
    agents: { list: () => [child], get: () => ({ followup(m: { content: { text: string }[] }) { seen.reminders++; notices.push(m.content[0].text); } }) },
    tools: { register(t: { execute: typeof send }) { send = t.execute; } },
    effect() {},
  } as unknown as Context;
  const host = {
    resolveImRoute: () => bound ? { preferChannel: "sim" } : { web: true },
    async sendReply() { seen.sends++; await setImmediate(); return { delivered: true, channel: "sim" }; },
    startTyping: () => () => {},
    async reportTurnFailure() { failures++; },
  } as unknown as ChannelHost;
  installImSend(ctx, main, host);
  return { seen, send, child, notices, failures: () => failures, emit: (session: {id: string}, type: string, data: object) => event(session, { type, data }) };
}

test("an unbound channel cannot turn a private branch's text into a web receipt", async () => {
  const { send, emit, seen } = harness();
  const branch = { id: "pa-heartbeat-test" };
  emit(branch, "turn/start", { turn: 1 });
  await assert.rejects(send({ text: "草稿" }, { agent: { session: branch } }), /未送达/);
  assert.equal(seen.receipts, 0);
  const root = { id: main };
  emit(root, "turn/start", { turn: 1 });
  assert.equal(await send({ text: "网页回复" }, { agent: { session: root } }), "已显示在网页");
  assert.equal(seen.receipts, 1);
});

test("live voice and its relay need an explicit route, ordinary audio keeps the incoming IM route", async () => {
  const { send, emit, seen } = harness(true);
  const voice = { id: "call" }, root = { id: main };
  emit(voice, "turn/start", { turn: 1 });
  await assert.rejects(send({ text: "在通话" }, { agent: { session: voice } }), /指定已绑定/);
  emit(root, "turn/start", { turn: 1 });
  emit(root, "user/message", { id: "opaque", source: { kind: "user", paMessage: { id: "pa-voice:1", channel: "voice" } } });
  await assert.rejects(send({ text: "转述" }, { agent: { session: root } }), /指定已绑定/);
  assert.equal(seen.receipts, 0);
  assert.match(await send({ text: "另外发的文字", to: "sim" }, { agent: { session: root } }), /已送达/);
  emit(root, "user/message", { id: "inbox", source: { kind: "user", paMessage: { id: "sim:audio", channel: "sim" } } });
  assert.match(await send({ text: "语音消息回复" }, { agent: { session: root } }), /已送达/);
  assert.equal(seen.sends, 2);
});

test("a plain claim after a missed delivery records no dispatch and never creates a receipt or a followup loop", async t => {
  const { emit, seen } = harness(true);
  const root = { id: main };
  const events: unknown[] = [];
  const trace = channel("pa.trace");
  const record = (event: unknown) => { events.push(event); };
  trace.subscribe(record);
  t.after(() => { trace.unsubscribe(record); });
  emit(root, "turn/start", {turn:7});
  emit(root, "user/message", {id:"notice",source:{kind:"pa-imgateway",replyTo:"fixture"}});
  emit(root, "assistant/message", {message:{content:[{type:"text",text:"已经发送"}]}});
  emit(root, "turn/end", {reason:{kind:"completed"}});
  await setImmediate();
  assert.deepEqual(seen, { receipts: 0, reminders: 0, sends: 0 });
  assert.deepEqual(events, [{ action: "im.reply", status: "no-dispatch", sessionId: main, turn: 7 }]);
});

test("concurrent duplicate dispatches obtain a single channel receipt", async () => {
  const { send, emit, seen } = harness(true);
  const root = { id: main };
  emit(root, "turn/start", { turn: 1 });
  const once = () => send({ text: "同一条" }, { agent: { session: root } });
  const attempts = await Promise.all([once(), once()]);
  assert.equal(attempts.filter(text => text.includes("已送达")).length, 1);
  assert.equal(seen.sends, 1);
  assert.equal(seen.receipts, 1);
  assert.match(await once(), /刚发过/);
});

test("waiting on a new worker stays quiet and later plain replies still get a delivery reminder", async () => {
  const { child, emit, seen } = harness();
  const root = { id: main };
  function finish() {
    emit(root, "assistant/message", { message: { content: [{ type: "text", text: "进展" }] } });
    emit(root, "turn/end", { reason: {kind:"completed"} });
  }
  emit(root, "turn/start", {turn:1});
  emit(root, "tool/call", {callId:"child",name:"coding"});
  emit(root, "tool/result", {message:{toolCallId:"child",isError:false}});
  finish();
  await setImmediate();
  assert.equal(seen.reminders, 0);
  child.status = "idle";
  emit(root, "turn/start", {turn:2});
  finish();
  await setImmediate();
  assert.equal(seen.reminders, 1);
});

test("a progress note goes out but still owes an answer", async () => {
  const root = { id: main };
  const agent = { agent: { session: root } };
  const said = (text: string) => ({ message: { content: text ? [{ type: "text", text }] : [] } });
  type Rig = ReturnType<typeof harness>;
  let serial = 0;
  async function deliver(r: Rig, text: string, progress?: boolean, cli = false) {
    const callId = `c${++serial}`;
    const args = { text, ...(progress ? { progress } : {}) };
    r.emit(root, "tool/call", cli ? { callId, name: "shell", arguments: "{}" } : { callId, name: "im_send", arguments: JSON.stringify(args) });
    assert.match(await r.send(args, agent), /已送达|刚发过/);
    r.emit(root, "tool/result", { message: { toolCallId: callId, isError: false },
      meta: cli ? { paActions: [{ name: "im_send", success: true, progress }] } : undefined });
  }
  function start() {
    const r = harness(true);
    r.child.status = "idle";
    r.emit(root, "turn/start", { turn: 1 });
    r.emit(root, "user/message", { id: "owner", source: { kind: "user", paMessage: { id: "sim:1", channel: "sim", conversation: "dm" } } });
    return r;
  }
  async function end(r: Rig, text = "", reason: object = { kind: "completed" }) {
    r.emit(root, "assistant/message", said(text));
    r.emit(root, "turn/end", { reason });
    await setImmediate();
    return r.notices;
  }
  for (const cli of [false, true]) {
    for (const text of ["", "查完了"]) {
      const r = start();
      await deliver(r, "我去翻翻日历", true, cli);
      const notices = await end(r, text);
      assert.equal(r.seen.sends, 1);
      assert.equal(notices.length, 1, `cli=${cli} text=${text}`);
      assert.match(notices[0], /只发了进度/);
      // The reminder itself is bounded, even if it only yields more progress.
      r.emit(root, "turn/start", { turn: 2 });
      r.emit(root, "user/message", { id: "notice", source: { kind: "pa-imgateway", replyTo: "sim:1" } });
      await deliver(r, "还在查", true, cli);
      assert.equal((await end(r)).length, 1);
    }
    const answered = start();
    await deliver(answered, "我去翻翻日历", true, cli);
    await deliver(answered, "明早九点到", false, cli);
    answered.emit(root, "user/message", { id: "thanks", source: { kind: "user", paMessage: { id: "sim:2", channel: "sim", conversation: "dm" } } });
    assert.deepEqual(await end(answered), [], "answered progress must not haunt a later quiet reply");

    const interrupted = start();
    await deliver(interrupted, "我去翻翻日历", true, cli);
    interrupted.emit(root, "user/message", { id: "more", source: { kind: "user", paMessage: { id: "sim:2", channel: "sim", conversation: "dm" } } });
    assert.equal((await end(interrupted)).length, 1);

    const repeated = start();
    await deliver(repeated, "明早九点到", true, cli);
    await deliver(repeated, "明早九点到", false, cli);
    assert.deepEqual(await end(repeated), []);
    assert.equal(repeated.seen.sends, 1);

    const empty = { kind: "error", error: { code: "EMPTY_RESPONSE" } };
    const failed = start();
    await deliver(failed, "我去翻翻日历", true, cli);
    await end(failed, "", empty);
    assert.equal(failed.failures(), 1);
    const done = start();
    await deliver(done, "明早九点到", false, cli);
    await end(done, "", empty);
    assert.equal(done.failures(), 0);
  }
  const waiting = start();
  await deliver(waiting, "我让助理去看", true);
  waiting.child.status = "running";
  waiting.emit(root, "tool/call", { callId: "w", name: "browser", arguments: "{}" });
  waiting.emit(root, "tool/result", { message: { toolCallId: "w", isError: false } });
  assert.deepEqual(await end(waiting), []);
  const update = start();
  update.child.status = "running";
  await deliver(update, "助理还在看，快好了", true);
  assert.deepEqual(await end(update), [], "an update on an earlier worker needs no reminder");
});

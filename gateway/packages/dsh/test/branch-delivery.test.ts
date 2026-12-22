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
  const child = { status: "running", session: { header: { parentSession: main, origin: "subagent" } } };
  type Emit = (session: {id: string}, event: {type: string; data: object}) => void;
  let event!: Emit;
  let send!: (input: {text:string;to?:string}, ctx: {agent: {session: {id: string}}}) => Promise<string>;
  const services = new Map<string, unknown>([
    ["paFork", { isInherited: () => true, info: () => ({ rootId: main }) }],
    ["paAgentmsg", { imSend() { seen.receipts++; return { key: "local" }; },
      isVoiceBranch: (agent: { session: { id: string } }) => agent.session.id === "call" }],
  ]);
  const ctx = {
    get: (name: string) => services.get(name),
    on(name: string, cb: Emit) { if (name === "session/event") event = cb; },
    agents: { list: () => [child], get: () => ({ followup() { seen.reminders++; } }) },
    tools: { register(t: { execute: typeof send }) { send = t.execute; } },
    effect() {},
  } as unknown as Context;
  const host = {
    resolveImRoute: () => bound ? { preferChannel: "sim" } : { web: true },
    async sendReply() { seen.sends++; await setImmediate(); return { delivered: true, channel: "sim" }; },
    startTyping: () => () => {},
  } as unknown as ChannelHost;
  installImSend(ctx, main, host);
  return { seen, send, child, emit: (session: {id: string}, type: string, data: object) => event(session, { type, data }) };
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

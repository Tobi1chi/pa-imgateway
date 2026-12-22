import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { InboundAction, OutboundMessage, SendResult } from "../src/index.ts";
import { sendPlanId } from "../src/outbox.ts";
import { Store } from "../src/store.ts";
import { direct, group, reply, rig, send, subscribe, until, update } from "./fake.ts";

const buttons = [{ id: "k.yes", label: "继续" }, { id: "k.no", label: "取消", style: "danger" as const }];
const message = (key: string, text: string, extra: Partial<OutboundMessage> = {}): OutboundMessage =>
  ({ key, text, conversation: direct, ...extra });

test("typing 重复调用无副作用，随后同一条流变成最后的回答", async t => {
  const r = await rig(t);
  await r.adapter.typing(direct);
  assert.equal(r.fake.requests(reply).length, 0);
  r.fake.message("typing");
  await until(() => r.messages.length);
  await Promise.all([r.adapter.typing(direct), r.adapter.typing(direct)]);
  const result = await r.adapter.send(message("typing-key", "最终回答"));
  assert.ok(result.ok);
  const streams = r.fake.requests(reply).map(frame => frame.body.stream);
  assert.deepEqual(streams.map(body => [body.finish, body.content]), [[false, "正在处理…"], [true, "最终回答"]]);
  assert.deepEqual(streams.map(body => body.id), Array(2).fill(result.messageIds[0]));
  assert.ok((await r.adapter.send(message("typing-key", "最终回答"))).ok);
  assert.equal(r.fake.requests(reply).length, 2);
});

test("partial 合并全文、截断超长片段，定稿幂等且余下正文和卡片主动推送", async t => {
  const r = await rig(t, { timings: { partialIntervalMs: 95 } });
  r.fake.message("partial");
  await until(() => r.messages.length);
  const first = await r.adapter.send(message("partial-key", "初稿", { partial: true, buttons,
    attachments: [{ kind: "file", path: "/does-not-exist", mime: "text/plain" }] }));
  assert.ok(first.ok);
  const id = first.messageIds[0];
  const long = "😀".repeat(6_000);
  await r.adapter.edit(direct, id, message("ignored-intermediate-key", "被合并", { partial: true }));
  await r.adapter.edit(direct, id, message("ignored-intermediate-key", long, { partial: true }));
  await until(() => r.fake.requests(reply).length === 2);
  const middle = r.fake.requests(reply)[1].body.stream;
  assert.ok(!middle.finish && middle.content.endsWith("…") && Buffer.byteLength(middle.content) <= 20_480);
  const final = message("final", long, { buttons });
  const result = await r.adapter.edit(direct, id, final);
  assert.ok(result.ok);
  assert.equal(result.messageIds.length, 3);
  assert.equal(result.messageIds[0], id);
  assert.equal(r.fake.requests(reply).length, 3);
  const sent = r.fake.requests(send);
  assert.equal(sent.length, 2);
  assert.equal(r.fake.requests(reply)[2].body.stream.content + sent[0].body.markdown.content, long);
  assert.equal(sent[1].body.msgtype, "template_card");
  assert.deepEqual(await r.adapter.edit(direct, id, { ...final, key: "new-key" }), result);
  assert.equal(r.fake.requests(send).length, 2);
  const ordinary = await r.adapter.edit(direct, sent[0].headers.req_id, final);
  assert.ok(!ordinary.ok && ordinary.reason === "unsupported");
});

test("没有入站目标时不发 partial，同 key 可以发送完整正文", async t => {
  const r = await rig(t);
  const result = await r.adapter.send(message("no-inbound", "半截内容", { partial: true, buttons }));
  assert.ok(!result.ok && result.reason === "unsupported");
  assert.equal(r.fake.requests(reply).length, 0);
  assert.equal(r.fake.requests(send).length, 0);
  assert.ok((await r.adapter.send(message("no-inbound", "完整正文"))).ok);
  assert.equal(r.fake.requests(send)[0].body.markdown.content, "完整正文");
});

test("平台拒绝开流时不推送初稿，同 key 可以发送完整正文", async t => {
  const r = await rig(t);
  r.fake.message("reject-opening");
  await until(() => r.messages.length);
  r.fake.configure(frame => frame.cmd === reply ? { code: 846604 } : undefined);
  const first = await r.adapter.send(message("rejected", "只是开头", { partial: true }));
  assert.ok(!first.ok && first.reason === "unsupported");
  assert.equal(r.fake.requests(reply).length, 1);
  assert.equal(r.fake.requests(send).length, 0);
  assert.ok((await r.adapter.send(message("rejected", "完整回答"))).ok);
  assert.equal(r.fake.requests(send)[0].body.markdown.content, "完整回答");
});

test("中间帧留出定稿额度", async t => {
  const r = await rig(t, { limits: { perMinute: 2 }, timings: { partialIntervalMs: 0 } });
  r.fake.message("reserve");
  await until(() => r.messages.length);
  const first = await r.adapter.send(message("reserve-key", "初稿", { partial: true }));
  assert.ok(first.ok);
  const id = first.messageIds[0];
  for (let i = 0; i < 5; i++) {
    assert.ok((await r.adapter.edit(direct, id, message("intermediate", String(i), { partial: true }))).ok);
  }
  assert.ok((await r.adapter.edit(direct, id, message("final", "最后一段"))).ok);
  assert.deepEqual(r.fake.requests(reply).map(frame => frame.body.stream.finish), [false, true]);
});

test("同 req_id 等待并吃掉迟到回执，别的会话送达且全程只有一条连接", async t => {
  const r = await rig(t, { timings: { ackTimeoutMs: 100 } });
  let finishes = 0;
  r.fake.configure(frame => {
    if (frame.cmd === send && frame.body.chatid === "other") return { delay: 45 };
    if (frame.cmd !== reply || !frame.body.stream.finish) return;
    finishes++;
    if (finishes === 1) return { delay: 150 };
    if (finishes === 2) return { drop: true };
  });
  const reqId = r.fake.message("stream-ack");
  await until(() => r.messages.length);
  const first = await r.adapter.send(message("ack-start", "初稿", { partial: true }));
  assert.ok(first.ok);
  const id = first.messageIds[0];
  const final = message("ack-final", "确定的定稿");
  const retry = () => r.adapter.edit(direct, id, final);
  const initial = await retry();
  assert.ok(!initial.ok && initial.reason === "unknown");
  const other = r.adapter.send(message("parallel", "并行消息", { conversation: "single:other" }));
  await until(() => r.fake.requests(send).length);
  const repeated = retry();
  assert.ok((await other).ok);
  const unknown = await repeated;
  assert.ok(!unknown.ok && unknown.reason === "unknown");
  assert.equal(finishes, 2);
  const stillUnknown = await retry();
  assert.ok(!stillUnknown.ok && stillUnknown.reason === "unknown");
  assert.equal(finishes, 2);
  const changed = await r.adapter.edit(direct, id, { ...final, text: "不能改写不明的定稿" });
  assert.ok(!changed.ok && changed.reason === "unsupported");
  r.fake.sockets[0].send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }));
  r.fake.message("ack-barrier");
  await until(() => r.messages.some(message => message.id.endsWith(":ack-barrier")));
  const result = await retry();
  assert.deepEqual(result, { ok: true, messageIds: [id] });
  assert.deepEqual(await retry(), result);
  const frames = r.fake.requests(reply);
  assert.ok(frames.every(frame => frame.headers.req_id === reqId && frame.body.stream.id === id));
  assert.equal(finishes, 3);
  assert.equal(r.fake.requests(subscribe).length, 1);
});

test("定稿已确认的流与后续分片分别记账", async t => {
  const r = await rig(t);
  r.fake.message("partial-ledger");
  await until(() => r.messages.length);
  const first = await r.adapter.send(message("initial", "初稿", { partial: true }));
  assert.ok(first.ok);
  const id = first.messageIds[0];
  let reject = true;
  r.fake.configure(frame => {
    if (frame.cmd === send && reject) {
      reject = false;
      return { code: 846609 };
    }
  });
  const final = message("same-final", "😀".repeat(6_000));
  const network = await r.adapter.edit(direct, id, final);
  assert.ok(!network.ok && network.reason === "network");
  assert.ok((await r.adapter.edit(direct, id, final)).ok);
  assert.equal(r.fake.requests(reply).length, 2);
  assert.equal(r.fake.requests(send).length, 2);
});

test("自动收尾保留提示，过期定稿推新消息，stop 也会收尾", async t => {
  const r = await rig(t, { timings: { streamDeadlineMs: 90 } });
  r.fake.message("expire");
  await until(() => r.messages.length);
  const initial = await r.adapter.send(message("expire-key", "长".repeat(9_000), { partial: true }));
  assert.ok(initial.ok);
  const id = initial.messageIds[0];
  await until(() => r.fake.requests(reply).some(frame => frame.body.stream.finish));
  const content = r.fake.requests(reply)[1].body.stream.content;
  assert.match(content, /还在处理，结果出来后单独发给你。$/);
  assert.ok(Buffer.byteLength(content) <= 20_480);
  assert.ok((await r.adapter.edit(direct, id, message("ignored", "过期的中间稿", { partial: true }))).ok);
  const final = await r.adapter.edit(direct, id, message("late-final", "单独来的定稿"));
  assert.ok(final.ok);
  assert.notEqual(final.messageIds[0], id);
  assert.deepEqual(await r.adapter.edit(direct, id, message("late-final", "单独来的定稿")), final);
  assert.equal(r.fake.requests(send).length, 1);

  r.fake.message("stop-target");
  await until(() => r.messages.length === 2);
  const beforeStop = await r.adapter.send(message("stopping", "准备停止", { partial: true }));
  assert.ok(beforeStop.ok);
  await r.adapter.stop();
  assert.equal(r.fake.requests(reply).at(-1)?.body.stream.finish, true);
  await r.start();
  const afterStop = await r.adapter.edit(direct, beforeStop.messageIds[0], message("after-stop", "重启后定稿"));
  assert.ok(afterStop.ok);
  assert.notEqual(afterStop.messageIds[0], beforeStop.messageIds[0]);
  assert.equal(r.fake.requests(send).length, 2);
});

test("sink.action 内可以编辑卡片和发消息，群聊单独更新点击者，点击去重跨重启", async t => {
  let handle = async (_: InboundAction) => {};
  const r = await rig(t, { timings: { cardAutoUpdateMs: 160 } }, true, { action: a => handle(a) });
  let edited: SendResult | undefined;
  handle = async a => {
    edited = await r.adapter.edit(a.conversation, a.messageId, message("card-edit", "收到，继续", { conversation: a.conversation }));
    await r.adapter.send(message("card-confirm", "确认", { conversation: a.conversation }));
    await r.adapter.typing(a.conversation);
  };
  const made = await r.adapter.send(message("card-key", "你要继续吗？", { conversation: "group:room", buttons }));
  assert.ok(made.ok);
  const id = made.messageIds[0];
  assert.equal(r.fake.requests(send)[0].body.template_card.sub_title_text, "你要继续吗？");
  const reqId = r.fake.event("template_card_event", { template_card_event: { card_type: "button_interaction",
    task_id: id, event_key: "k.yes" } }, group);
  await until(() => edited);
  assert.ok(edited?.ok);
  await until(() => r.fake.requests(send).length === 2);
  assert.equal(r.actions[0].key, "card-key");
  assert.equal(r.actions[0].buttonId, "k.yes");
  const frame = r.fake.requests(update)[0];
  assert.equal(frame.headers.req_id, reqId);
  assert.deepEqual(frame.body.userids, ["reader"]);
  assert.equal(frame.body.response_type, "update_template_card");
  assert.equal(frame.body.template_card.task_id, id);
  assert.equal(frame.body.template_card.sub_title_text, "收到，继续");
  const placeholder = frame.body.template_card.button_list[0];
  assert.equal(placeholder.text, "已处理");
  await r.adapter.stop();
  await r.start();
  r.fake.event("template_card_event", { task_id: id, event_key: "k.no" }, group);
  r.fake.event("template_card_event", { task_id: id, event_key: placeholder.key }, { ...group, from: { userid: "different" } });
  await delay(185);
  assert.equal(r.actions.length, 1);
  assert.equal(r.fake.requests(update).length, 1);
});

test("sink.action 失败仍按时自动更新，已用过或过期回调不能编辑", async t => {
  const r = await rig(t, { timings: { cardAutoUpdateMs: 65 } }, true, { async action() { throw new Error("temporary"); } });
  const result = await r.adapter.send(message("slow-action", "开始？", { buttons }));
  assert.ok(result.ok);
  const id = result.messageIds[0];
  r.fake.event("template_card_event", { task_id: id, event_key: "k.no" });
  await until(() => r.fake.requests(update).length);
  const card = r.fake.requests(update)[0].body.template_card;
  assert.equal(card.button_list[0].text, "已选：取消");
  assert.equal(card.task_id, id);
  await until(() => r.actions.length >= 2);
  const edit = await r.adapter.edit(direct, id, message("too-late", "另外改"));
  assert.ok(!edit.ok && edit.reason === "unsupported");
});

test("卡片明确被拒才降级，数字选项跨重启、全角、一次性、忽略超期与范围外", async t => {
  const r = await rig(t, { botName: "帮 手" });
  let status = 40058;
  r.fake.configure(frame => frame.cmd === send && frame.body.msgtype === "template_card" ? { code: status } : undefined);
  const input = message("text-fallback", "想继续吗？", { conversation: "group:room", buttons });
  const result = await r.adapter.send(input);
  assert.ok(result.ok);
  const markdown = r.fake.requests(send)[1].body.markdown.content;
  assert.match(markdown, /想继续吗？.*1\. 继续.*2\. 取消/s);
  await r.adapter.stop();
  await r.start();
  r.fake.message("out-of-range", "@帮 手 ５", group);
  r.fake.message("chosen", "@帮 手 ２", group);
  r.fake.message("second-choice", "@帮 手 １", group);
  await until(() => r.actions.length === 1 && r.messages.length === 2);
  assert.equal(r.actions[0].key, "text-fallback");
  assert.equal(r.actions[0].buttonId, "k.no");
  assert.equal(r.actions[0].messageId, result.messageIds[0]);
  assert.deepEqual(r.messages.map(m => m.text), ["５", "１"]);
  assert.ok((await r.adapter.send({ ...input, key: "expired" })).ok);
  const db = new DatabaseSync(join(r.dataDir, "state.db"));
  try {
    db.prepare("UPDATE records SET value = json_set(value, '$.expires', ?) WHERE kind = 'choices'").run(Date.now() - 1);
  } finally { db.close(); }
  r.fake.message("expired-option", "@帮 手 ２", group);
  await until(() => r.messages.length === 3);
  assert.equal(r.actions.length, 1);
  status = -1;
  const unknown = await r.adapter.send({ ...input, key: "unknown-card" });
  assert.ok(!unknown.ok && unknown.reason === "unknown");
  assert.equal(r.fake.requests(send).filter(frame => frame.body.msgtype === "markdown").length, 2);
});

test("buttons:text 不尝试发卡片，新选项覆盖旧选项", async t => {
  const r = await rig(t, { buttons: "text" });
  const path = join(r.dataDir, "input.txt");
  writeFileSync(path, "file sample");
  assert.ok((await r.adapter.send(message("old-options", "以前", { buttons }))).ok);
  const result = await r.adapter.send(message("new-options", "现在", {
    buttons: [{ id: "new", label: "新按钮" }],
    attachments: [{ kind: "file", path, mime: "text/plain" }],
  }));
  assert.ok(result.ok);
  r.fake.message("numeric", "１");
  await until(() => r.actions.length);
  assert.equal(r.actions[0].buttonId, "new");
  assert.equal(r.actions[0].key, "new-options");
  assert.equal(r.actions[0].messageId, result.messageIds[2]);
  assert.ok(r.fake.requests(send).every(frame => frame.body.msgtype !== "template_card"));
});

test("partial 首帧超时后同 key 保持 unknown，且不会再写一帧", async t => {
  const r = await rig(t);
  r.fake.message("partial-unknown");
  await until(() => r.messages.length);
  r.fake.configure(frame => frame.cmd === reply && !frame.body.stream.finish ? { drop: true } : undefined);
  const input = message("partial-unknown-key", "占位", { partial: true });
  for (const attempt of [input, { ...input, text: "再次调用" }]) {
    const result = await r.adapter.send(attempt);
    assert.ok(!result.ok && result.reason === "unknown");
  }
  assert.equal(r.fake.requests(reply).length, 1);
});

test("群聊多人点击同一张卡，分别自动更新各人的卡片", async t => {
  const r = await rig(t);
  const result = await r.adapter.send(message("group-clicks", "选一个", { conversation: "group:room", buttons }));
  assert.ok(result.ok);
  const task_id = result.messageIds[0];
  r.fake.event("template_card_event", { task_id, event_key: "k.yes" }, group);
  r.fake.event("template_card_event", { task_id, event_key: "k.no" }, { ...group, from: { userid: "another" } });
  await until(() => r.fake.requests(update).length === 2);
  assert.deepEqual(new Map(r.fake.requests(update).map(frame =>
    [frame.body.userids[0], frame.body.template_card.button_list[0].text])),
  new Map([["reader", "已选：继续"], ["another", "已选：取消"]]));
});

test("通知和审批跳过 typing，认领后的流仅供原 key 或按流 ID 的 edit 使用", async t => {
  const r = await rig(t, { timings: { partialIntervalMs: 0 } });
  r.fake.message("ownership");
  await until(() => r.messages.length);
  await r.adapter.typing(direct);
  const id = r.fake.requests(reply)[0].body.stream.id;
  for (const kind of ["notice", "approval"] as const) {
    const result = await r.adapter.send(message(kind, kind, { presentation: { kind } }));
    assert.ok(result.ok);
    assert.notEqual(result.messageIds[0], id);
  }
  assert.equal(r.fake.requests(reply).length, 1);

  const a = message("owner-a", "A 的第一段", { partial: true });
  assert.deepEqual(await r.adapter.send(a), { ok: true, messageIds: [id] });
  assert.ok((await r.adapter.send(message("ordinary-b", "B 的普通回复"))).ok);
  const otherDraft = await r.adapter.send(message("partial-b", "B 的半截回复", { partial: true }));
  assert.ok(!otherDraft.ok && otherDraft.reason === "unsupported");
  assert.equal(r.fake.requests(send).length, 3);
  assert.ok((await r.adapter.send(message("partial-b", "B 的完整回复"))).ok);
  assert.deepEqual(await r.adapter.send({ ...a, text: "A 的新一段" }), { ok: true, messageIds: [id] });
  assert.deepEqual(await r.adapter.edit(direct, id, message("edit-a", "A 的定稿")), { ok: true, messageIds: [id] });
  assert.deepEqual(r.fake.requests(reply).map(({ body }) => [body.stream.content, body.stream.finish]), [
    ["正在处理…", false], ["A 的第一段", false], ["A 的新一段", false], ["A 的定稿", true],
  ]);
  assert.deepEqual(r.fake.requests(send).map(({ body }) => body.markdown.content),
    ["notice", "approval", "B 的普通回复", "B 的完整回复"]);
});

function setRateWindow(dataDir: string, full = false) {
  const db = new DatabaseSync(join(dataDir, "state.db"));
  try {
    if (full) db.prepare("INSERT INTO limits(account, scope, at) VALUES ('fixture', ?, ?)").run(direct, Date.now());
    else db.prepare("UPDATE limits SET at = 0 WHERE scope = ?").run(direct);
  } finally {
    db.close();
  }
}

test("未写出的待定稿给其他完整消息让路，原 key 仍可重试", async t => {
  const r = await rig(t, { limits: { perMinute: 2 } });
  r.fake.message("blocked");
  await until(() => r.messages.length);
  const first = await r.adapter.send(message("pending-final", "草稿", { partial: true }));
  assert.ok(first.ok);
  setRateWindow(r.dataDir, true);
  const final = message("pending-final", "原定稿");
  const limited = await r.adapter.send(final);
  assert.ok(!limited.ok && limited.reason === "rate-limited");
  assert.equal(r.fake.requests(reply).length, 1);

  setRateWindow(r.dataDir);
  assert.ok((await r.adapter.send(message("free-one", "单独发送"))).ok);
  const otherDraft = await r.adapter.send(message("free-two", "单独的 partial", { partial: true }));
  assert.ok(!otherDraft.ok && otherDraft.reason === "unsupported");
  assert.deepEqual(r.fake.requests(send).map(({ body }) => body.markdown.content), ["单独发送"]);
  assert.equal(r.fake.requests(reply).length, 1);

  setRateWindow(r.dataDir);
  assert.deepEqual(await r.adapter.send(final), first);
  assert.equal(r.fake.requests(reply)[1].body.stream.content, "原定稿");
});

test("定稿没有写出时可以 edit 改稿，写出并确认后保留定稿", async t => {
  const r = await rig(t, { limits: { perMinute: 2 } });
  r.fake.message("revise");
  await until(() => r.messages.length);
  const first = await r.adapter.send(message("revise-opening", "草稿", { partial: true }));
  assert.ok(first.ok);
  const id = first.messageIds[0];
  setRateWindow(r.dataDir, true);
  const failed = await r.adapter.edit(direct, id, message("old-edit", "旧定稿"));
  assert.ok(!failed.ok && failed.reason === "rate-limited");
  assert.equal(r.fake.requests(reply).length, 1);

  setRateWindow(r.dataDir);
  const revised = message("new-edit", "新定稿");
  assert.deepEqual(await r.adapter.edit(direct, id, revised), first);
  assert.equal(r.fake.requests(reply)[1].body.stream.content, "新定稿");
  const alreadySent = await r.adapter.edit(direct, id, { ...revised, text: "再次改稿" });
  assert.ok(!alreadySent.ok && alreadySent.reason === "unsupported");
});

test("停止用重启提示替换占位、保留草稿，重启后原 id 的定稿可以送达", async t => {
  const r = await rig(t);
  const other = "single:another";
  r.fake.message("one");
  r.fake.message("two", "草稿所在会话", { from: { userid: "another" } });
  await until(() => r.messages.length === 2);
  await r.adapter.typing(direct);
  const placeholder = r.fake.requests(reply)[0].body.stream.id;
  const partial = await r.adapter.send(message("other-stream", "收到的一部分", { partial: true, conversation: other }));
  assert.ok(partial.ok);
  await r.adapter.stop();

  const finished = new Map(r.fake.requests(reply).map(frame => frame.body.stream)
    .filter(stream => stream.finish).map(stream => [stream.id, stream.content]));
  assert.equal(finished.get(placeholder), "我重启一下，结果稍后单独发给你。");
  assert.equal(finished.get(partial.messageIds[0]), "收到的一部分\n\n我重启一下，结果稍后单独发给你。");
  await r.start();
  const final = await r.adapter.edit(direct, placeholder, message("after-stop", "重启后的答案"));
  assert.ok(final.ok);
  assert.equal(r.fake.requests(send)[0].body.markdown.content, "重启后的答案");
});

test("事件只有 chatid 也归到群聊，更新时指定点击者", async t => {
  const r = await rig(t);
  const result = await r.adapter.send(message("without-chattype", "说点什么？", { conversation: "group:room", buttons }));
  assert.ok(result.ok);
  r.fake.event("template_card_event", { task_id: result.messageIds[0], event_key: "k.yes" }, { ...group, chattype: undefined });
  await until(() => r.actions.length && r.fake.requests(update).length);
  assert.equal(r.actions[0].conversation, "group:room");
  assert.equal(r.actions[0].key, "without-chattype");
  assert.deepEqual(r.fake.requests(update)[0].body.userids, ["reader"]);
});

test("标题完整时按去掉第一段后的正文折叠，降级文字仍带原文", async t => {
  const r = await rig(t);
  const title = "请确认这份审批";
  const content = "正".repeat(108);
  const input = message("card-copy", title + "\r\n\r\n" + content, { buttons, presentation: { title, kind: "approval" } });
  assert.ok((await r.adapter.send(input)).ok);
  const frames = r.fake.requests(send);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].body.template_card.main_title.title, title);
  assert.equal(frames[0].body.template_card.sub_title_text, content);

  r.fake.configure(frame => frame.cmd === send && frame.body.msgtype === "template_card" ? { code: 40058 } : undefined);
  assert.ok((await r.adapter.send({ ...input, key: "card-copy-fallback" })).ok);
  assert.ok((r.fake.requests(send).at(-1) ?? assert.fail("Expected r.fake.requests")).body.markdown.content.startsWith(input.text + "\n\n"));
});

test("更新卡片去掉重复标题，标题截断时保留全文，副文本装不下时补发", async t => {
  const r = await rig(t, { timings: { cardAutoUpdateMs: 1_000 } });
  for (const title of ["更新通知", "长".repeat(30), "巨".repeat(116)]) {
    const card = await r.adapter.send(message("card-edit-" + title, "更新之前", { buttons }));
    assert.ok(card.ok);
    const id = card.messageIds[0];
    r.fake.event("template_card_event", { task_id: id, event_key: "k.yes" });
    await until(() => r.actions.some(action => action.messageId === id));

    const text = title + "\n\n更新后的内容";
    const result = await r.adapter.edit(direct, id, message("update", text, { presentation: { title, kind: "notice" } }));
    assert.ok(result.ok);
    const payload = (r.fake.requests(update).at(-1) ?? assert.fail("Expected r.fake.requests")).body.template_card;
    if (title.length < 26) assert.equal(payload.sub_title_text, "更新后的内容");
    else if (title.length < 112) assert.equal(payload.sub_title_text, text);
    else assert.equal((r.fake.requests(send).at(-1) ?? assert.fail("Expected r.fake.requests")).body.markdown.content, text);
  }
});

test("流式中间帧和定稿分段都遵守字符与字节上限", async t => {
  const r = await rig(t, { timings: { partialIntervalMs: 0 } });
  r.fake.message("length-limits");
  await until(() => r.messages.length);
  const first = await r.adapter.send(message("length-limits", "A".repeat(9_000), { partial: true }));
  assert.ok(first.ok);
  const id = first.messageIds[0];
  assert.ok((await r.adapter.edit(direct, id, message("middle", "汉".repeat(9_000), { partial: true }))).ok);
  const final = "x".repeat(7_000) + "😀".repeat(5_300);
  assert.ok((await r.adapter.edit(direct, id, message("final", final))).ok);
  const streams = r.fake.requests(reply).map(({ body }) => body.stream.content as string);
  const pushes = r.fake.requests(send).map(({ body }) => body.markdown.content as string);
  assert.ok(streams[0].endsWith("…") && streams[1].endsWith("…"));
  assert.ok([...streams, ...pushes].every(text => text.length <= 6820 && Buffer.byteLength(text) <= 20480));
  assert.equal(streams.at(-1) + pushes.join(""), final);
});

test("卡片降级文字过长时分段保留全文", async t => {
  const r = await rig(t);
  const title = "标题";
  const text = title + " ".repeat(8_000) + "\n\n请选择。";
  r.fake.configure(frame => frame.cmd === send && frame.body.msgtype === "template_card" ? { code: 40058 } : undefined);
  const result = await r.adapter.send(message("long-card-fallback", text, { buttons, presentation: { kind: "approval", title } }));
  assert.ok(result.ok);
  const frames = r.fake.requests(send);
  assert.equal(frames[0].body.msgtype, "template_card");
  const pushes = frames.slice(1).map(({ body }) => body.markdown.content as string);
  assert.ok(pushes.length > 1);
  assert.ok(pushes.every(part => part.length <= 6820 && Buffer.byteLength(part) <= 20480));
  assert.ok(pushes.join("").startsWith(text + "\n\n"));
  r.fake.message("long-fallback-choice", "1");
  await until(() => r.actions.length);
  assert.equal(r.actions[0].key, "long-card-fallback");
  assert.equal(r.actions[0].messageId, result.messageIds.at(-1));
});

test("中间帧回执丢失时，从未写出的定稿改推送且只发送一次", async t => {
  const r = await rig(t, { timings: { ackTimeoutMs: 70, partialIntervalMs: 0 } });
  r.fake.message("no-middle-ack");
  await until(() => r.messages.length);
  const first = await r.adapter.send(message("opening", "开头", { partial: true }));
  assert.ok(first.ok);
  const id = first.messageIds[0];
  r.fake.configure(frame => frame.cmd === reply && frame.body.stream.content === "中间稿" ? { drop: true } : undefined);
  const middle = await r.adapter.edit(direct, id, message("middle", "中间稿", { partial: true }));
  assert.ok(!middle.ok && middle.reason === "unknown");
  const final = message("final", "完整的答案");
  const finished = await r.adapter.edit(direct, id, final);
  assert.ok(finished.ok);
  assert.deepEqual(await r.adapter.edit(direct, id, final), finished);
  assert.deepEqual(r.fake.requests(reply).map(({ body }) => body.stream.content), ["开头", "中间稿"]);
  assert.deepEqual(r.fake.requests(send).map(({ body }) => body.markdown.content), ["完整的答案"]);
  assert.equal(r.fake.requests(subscribe).length, 1);
});

test("重启后按已保存的流归属和期限收尾", async t => {
  const r = await rig(t, {}, false);
  const store = new Store(r.dataDir, r.options.botId);
  const id = "persisted-stream";
  const now = Date.now();
  const reqId = "persisted-callback";
  try {
    store.set("stream", id, {
      id, conversation: direct, text: "已经保存的草稿", lastAt: now, deadline: now + 400, expires: now + 1_000,
      phase: "open", owner: sendPlanId(message("owner", "")), placeholder: false, confirmed: true,
      target: { id: "old-inbound", conversation: direct, reqId, received: now, used: 1 },
    });
    store.set("active-stream", direct, id);
  } finally {
    store.db.close();
  }
  await r.start();
  const other = await r.adapter.send(message("another-key", "别人的半截", { partial: true }));
  assert.ok(!other.ok && other.reason === "unsupported");
  const frame = await until(() => r.fake.requests(reply).find(frame => frame.headers.req_id === reqId));
  assert.equal(frame.body.stream.id, id);
  assert.equal(frame.body.stream.finish, true);
  assert.match(frame.body.stream.content, /^已经保存的草稿\n\n/);
  assert.equal(r.fake.requests(send).length, 0);
});

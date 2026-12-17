import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { OutboundMessage, SendResult } from "../src/index.ts";
import { direct, reply, rig, send, subscribe, until } from "./fake.ts";

function m(key: string, extra: Partial<OutboundMessage> = {}): OutboundMessage {
  return { conversation: direct, key, text: "你好", ...extra };
}

function reason(result: SendResult, expected: string) {
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, expected, result.detail);
  return result.ok ? undefined : result;
}

test("无效会话、空消息和不合规附件会在发送前拦住", async t => {
  const { adapter, fake, dataDir } = await rig(t);
  const tiny = join(dataDir, "tiny.txt");
  writeFileSync(tiny, "four");
  reason(await adapter.send(m("prefix", { conversation: "reader" })), "unsupported");
  reason(await adapter.send(m("empty", { text: "  " })), "unsupported");
  for (const path of [tiny, join(dataDir, "missing")]) {
    reason(await adapter.send(m(path, { attachments: [{ kind: "file", path, mime: "text/plain" }] })), "unsupported");
  }
  assert.equal(fake.requests(send).length, 0);
  assert.equal(fake.requests("aibot_upload_media_init").length, 0);
});

test("长文、媒体和多张卡片按顺序发送，正确标注 chat_type", async t => {
  const { adapter, fake, dataDir } = await rig(t);
  const image = join(dataDir, "sample.png");
  const voice = join(dataDir, "sample.amr");
  const file = join(dataDir, "fallback.webp");
  writeFileSync(image, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(660_000)]));
  writeFileSync(voice, "#!AMR\ncontent");
  writeFileSync(file, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPcontent")]));
  const text = "😀".repeat(6_000);
  const buttons = Array.from({ length: 7 }, (_, i) => ({ id: `k.${i}`, label: "超长按钮".repeat(5),
    style: (["primary", "default", "danger"] as const)[i % 3] }));
  const result = await adapter.send(m("sequence", { conversation: "group:room", text,
    presentation: { kind: "approval", title: "审批标题" },
    attachments: [
      { kind: "image", path: image, mime: "image/png" },
      { kind: "voice", path: voice, mime: "audio/amr" },
      { kind: "image", path: file, mime: "image/webp" },
    ], buttons }));
  assert.ok(result.ok);
  assert.equal(result.messageIds.length, 7);
  assert.equal(new Set(result.messageIds).size, 7);
  const sent = fake.requests(send).map(frame => frame.body);
  assert.deepEqual(sent.map(body => body.msgtype), ["markdown", "markdown", "image", "voice", "file", "template_card", "template_card"]);
  assert.ok(sent.every(body => body.chatid === "room" && body.chat_type === 2));
  assert.equal(sent.slice(0, 2).map(body => body.markdown.content).join(""), text);
  const uploads = fake.requests("aibot_upload_media_init").map(frame => frame.body);
  assert.deepEqual(uploads.map(body => [body.type, body.total_chunks]), [["image", 2], ["voice", 1], ["file", 1]]);
  for (const frame of fake.requests("aibot_upload_media_chunk")) {
    assert.ok(Buffer.from(frame.body.base64_data, "base64").length <= 512 * 1024);
  }
  const card = sent[5].template_card;
  assert.equal(card.main_title.title, "审批标题");
  assert.deepEqual(card.button_list.map((b: { key: string; style: number }) => [b.key, b.style]),
    buttons.slice(0, 6).map((button, i) => [button.id, i % 3 + 1]));
  assert.ok(card.button_list.every((b: { text: string }) => b.text.endsWith("…")));
  assert.match(card.task_id, /^[0-9A-Za-z_@-]{1,128}$/);
  assert.equal(card.task_id, result.messageIds[5]);
  assert.equal(sent[6].template_card.button_list.length, 1);
});

test("主动推送窗口、平台限流、未订阅和不支持的回执单独映射", async t => {
  const { fake, adapter, messages } = await rig(t);
  let code = 846607;
  fake.configure(frame => frame.cmd === send ? { code } : undefined);
  reason(await adapter.send(m("never")), "window-closed");
  fake.message("seen");
  await until(() => messages.length);
  code = 846609;
  reason(await adapter.send(m("no-sub")), "network");
  code = 40058;
  const invalid = reason(await adapter.send(m("invalid")), "unsupported");
  assert.match((invalid ?? assert.fail("Expected invalid")).detail, /40058.*test acknowledgement/);
  code = -1;
  reason(await adapter.send(m("indeterminate")), "unknown");
  code = 846607;
  const limited = reason(await adapter.send(m("limited")), "rate-limited");
  assert.ok(((limited ?? assert.fail("Expected limited")).retryAfterMs ?? assert.fail("Expected limited")) > 0);
  code = 0;
  const sent = fake.requests(send).length;
  reason(await adapter.send(m("limited")), "rate-limited");
  assert.equal(fake.requests(send).length, sent);
  assert.ok(fake.requests(send).every(frame => frame.body.chatid === "reader" && frame.body.chat_type === 1));
});

test("45009/45033 统一限流且重复触发逐次加长会话退避", async t => {
  const { adapter, fake, dataDir } = await rig(t);
  let code = 45009;
  fake.configure(frame => frame.cmd === send ? { code } : undefined);
  const first = reason(await adapter.send(m("server-limit")), "rate-limited");
  const db = new DatabaseSync(join(dataDir, "state.db"));
  try {
    db.prepare("UPDATE records SET value = ? WHERE kind = 'backoff'")
      .run(JSON.stringify({ until: 0, interval: (first ?? assert.fail("Expected first")).retryAfterMs }));
  } finally { db.close(); }
  code = 45033;
  const second = reason(await adapter.send(m("server-limit")), "rate-limited");
  assert.ok(((second ?? assert.fail("Expected second")).retryAfterMs ?? assert.fail("Expected second")) > ((first ?? assert.fail("Expected first")).retryAfterMs ?? assert.fail("Expected first")));
});

test("发送凭证失效后停止快速重连，未送达分片之后可以再发", async t => {
  const { fake, adapter, states } = await rig(t, { timings: { authRetryMs: 180 } });
  let invalidate = true;
  fake.configure(frame => frame.cmd === send && invalidate ? { code: 846601 } : undefined);
  reason(await adapter.send(m("auth")), "auth");
  assert.equal(states.at(-1)?.status, "needs-login");
  assert.match(((states.at(-1) ?? assert.fail("Expected states.at")).detail ?? assert.fail("Expected states.at")), /未开启长连接/);
  const attempts = fake.requests(subscribe).length;
  await delay(60);
  assert.equal(fake.requests(subscribe).length, attempts);
  invalidate = false;
  await until(() => states.at(-1)?.status === "connected");
  assert.ok((await adapter.send(m("auth"))).ok);
  assert.equal(fake.requests(send).length, 2);
});

test("成功分片在故障、并发重试和适配器重启后都只发一次", async t => {
  const r = await rig(t);
  let failSecond = true;
  r.fake.configure(frame => {
    if (frame.cmd === send && frame.body.markdown?.content === "后".repeat(500) && failSecond) {
      failSecond = false;
      return { code: 846609 };
    }
  });
  const text = "前".repeat(6_818) + "\n\n" + "后".repeat(500);
  reason(await r.adapter.send(m("ledger", { text })), "network");
  await r.adapter.stop();
  await r.start();
  const calls = await Promise.all(Array.from({ length: 6 }, () => r.adapter.send(m("ledger", { text }))));
  assert.ok(calls[0].ok);
  assert.ok(calls.every(result => JSON.stringify(result) === JSON.stringify(calls[0])));
  assert.equal(r.fake.requests(send).length, 3);
  assert.equal(r.fake.requests(send).filter(frame => frame.body.markdown.content.startsWith("前")).length, 1);
});

test("超时、发送后断开和无连接各自保留正确的幂等状态", async t => {
  const r = await rig(t);
  r.fake.configure(frame => {
    if (frame.cmd === send) return frame.body.markdown.content === "断线" ? { close: true } : { drop: true };
  });
  reason(await r.adapter.send(m("timeout")), "unknown");
  reason(await r.adapter.send(m("timeout")), "unknown");
  reason(await r.adapter.send(m("disconnect", { text: "断线" })), "unknown");
  reason(await r.adapter.send(m("network-2")), "network");
  await until(() => r.states.at(-1)?.status === "connected");
  r.fake.configure(() => undefined);
  assert.ok((await r.adapter.send(m("network-2"))).ok);
  await r.adapter.stop();
  await r.start();
  reason(await r.adapter.send(m("disconnect", { text: "断线" })), "unknown");
  reason(await r.adapter.send(m("timeout")), "unknown");
  assert.equal(r.fake.requests(send).length, 3);
});

test("SIGKILL 留下的发送中记录重启后是 unknown", async t => {
  const r = await rig(t, {}, false);
  r.fake.configure(frame => frame.cmd === send ? { drop: true } : undefined);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createWeComAdapter } from './src/index.ts';
    const a = createWeComAdapter({ botId: 'fixture', secret: 'test-value', wsUrl: process.env.TEST_SOCKET,
      dataDir: process.env.TEST_DB, timings: { ackTimeoutMs: 3000 } });
    await a.start({
      async message() {}, async action() {}, state(s) {
        if (s.status === 'connected') void a.send({ conversation: 'single:reader', key: 'interrupted', text: '你好' });
      }
    });
  `], { stdio: "ignore", env: { ...process.env, TEST_SOCKET: r.fake.wsUrl, TEST_DB: r.dataDir } });
  t.after(() => { if (!child.killed && child.exitCode === null) child.kill("SIGKILL"); });
  await until(() => r.fake.requests(send).length);
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  assert.equal((await exited)[1], "SIGKILL");
  await r.start();
  reason(await r.adapter.send(m("interrupted")), "unknown");
  assert.equal(r.fake.requests(send).length, 1);
});

test("本地滑动限流持久化，短等待会真正等待", async t => {
  const r = await rig(t, { limits: { perMinute: 1, perHour: 2 }, timings: { rateWaitMaxMs: 180 } });
  assert.ok((await r.adapter.send(m("one"))).ok);
  await r.adapter.stop();
  await r.start();
  reason(await r.adapter.send(m("two")), "rate-limited");
  const db = new DatabaseSync(join(r.dataDir, "state.db"));
  try {
    db.prepare("UPDATE limits SET at = ? WHERE scope = ?").run(Date.now() - 59_920, direct);
  } finally { db.close(); }
  const time = Date.now();
  assert.ok((await r.adapter.send(m("two"))).ok);
  assert.ok(Date.now() - time >= 45);
  const age = new DatabaseSync(join(r.dataDir, "state.db"));
  try {
    age.prepare("UPDATE limits SET at = ? WHERE scope = ?").run(Date.now() - 60_500, direct);
  } finally { age.close(); }
  reason(await r.adapter.send(m("three")), "rate-limited");
  assert.ok((await r.adapter.send(m("other", { conversation: "group:other" }))).ok);
  assert.equal(r.fake.requests(send).length, 3);
});

test("上传超时可重试，上传额度独立，确认素材可复用", async t => {
  const r = await rig(t, { limits: { uploadsPerMinute: 2 } });
  const path = join(r.dataDir, "content.txt");
  writeFileSync(path, "example payload");
  const attachments = [{ kind: "file", path, mime: "text/plain" }] as const;
  let failInit = true;
  let failSend = true;
  r.fake.configure(frame => {
    if (frame.cmd === "aibot_upload_media_init" && failInit) return { drop: true };
    if (frame.cmd === send && frame.body.msgtype === "file" && failSend) return { code: 846609 };
  });
  const message = m("upload", { text: "", attachments: [...attachments] });
  reason(await r.adapter.send(message), "network");
  failInit = false;
  reason(await r.adapter.send(message), "network");
  failSend = false;
  assert.ok((await r.adapter.send(message)).ok);
  reason(await r.adapter.send(m("another", { text: "", attachments: [...attachments] })), "rate-limited");
  assert.ok((await r.adapter.send(m("text-alone"))).ok);
  assert.equal(r.fake.requests("aibot_upload_media_init").length, 2);
});

test("replyTo 使用回调 req_id，重复或平台明确拒绝后降级推送", async t => {
  const r = await rig(t);
  const reqId = r.fake.message("target");
  await until(() => r.messages.length);
  const sendReply = (key: string, id = r.messages[0].id) => r.adapter.send(m(key, { replyTo: id }));
  assert.ok((await sendReply("first")).ok);
  assert.equal(r.fake.requests(reply)[0].headers.req_id, reqId);
  assert.equal(r.fake.requests(reply)[0].body.stream.finish, true);
  assert.ok((await sendReply("second")).ok);
  assert.equal(r.fake.requests(send).length, 1);
  const errors = [846604, 846605, 846606, 846608];
  r.fake.configure(frame => frame.cmd === reply ? { code: errors.shift() } : undefined);
  for (const i of [1, 2, 3, 4]) {
    r.fake.message(`rejected-${i}`);
    const inbound = await until(() => r.messages.find(m => m.id.endsWith(`:rejected-${i}`)));
    assert.ok((await sendReply(`fallback-${i}`, inbound.id)).ok);
  }
  assert.equal(r.fake.requests(reply).length, 5);
  assert.equal(r.fake.requests(send).length, 5);
});

test("24 小时之前的入站既不开 typing，也不拿旧回调作被动回复", async t => {
  const r = await rig(t);
  r.fake.message("old", "历史消息", { create_time: Math.floor(Date.now() / 1000) - 25 * 3600 });
  await until(() => r.messages.length);
  await r.adapter.typing(direct);
  assert.ok((await r.adapter.send(m("reply-old", { replyTo: r.messages[0].id }))).ok);
  assert.equal(r.fake.requests(reply).length, 0);
  assert.equal(r.fake.requests(send).length, 1);
});

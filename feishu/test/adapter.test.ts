import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, truncateSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import dns from "node:dns";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { createFeishuAdapter } from "../src/index.ts";
import type { ChannelSink, FeishuConfig, FeishuOptions, InboundAction, InboundMessage, OutboundMessage, SendResult } from "../src/index.ts";
import { apply, inject, name } from "../src/plugin.ts";
import { APP_ID, BOT_ID, FakeFeishu, FAKE_SECRET, envelope, message } from "./fake-feishu/server.ts";

const nativeSetTimeout = globalThis.setTimeout;
const IM = "/open-apis/im/v1";
const MiB = 1024 * 1024;
const defaults = { appId: APP_ID, appSecret: FAKE_SECRET, rateLimits: { conversationQps: 500, appQps: 500 } };
const output = (key: string, text = "你好", extra: Partial<OutboundMessage> = {}): OutboundMessage =>
  ({ key, conversation: "oc_test", text, ...extra });
const urls = (server: FakeFeishu) => server.requests.filter(req => req.path === IM + "/messages" || req.path.endsWith("/reply"));
const editRequests = (server: FakeFeishu, id: string) => server.requests.filter(req => req.path === `${IM}/messages/${id}` && req.method !== "GET");

async function until(check: () => unknown, label = "condition"): Promise<void> {
  const deadline = performance.now() + 3_000;
  while (!check()) {
    if (performance.now() > deadline) assert.fail(`Timed out waiting for ${label}`);
    await delay(8);
  }
}

function dir(label: string): string {
  mkdirSync(".tmp", { recursive: true, mode: 0o700 });
  return mkdtempSync(resolve(".tmp", label + "-"));
}

function ids(result: SendResult): string[] {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result.messageIds;
}

function reason(result: SendResult): string {
  if (result.ok) assert.fail(JSON.stringify(result));
  return result.reason;
}

function collect(overrides: Partial<ChannelSink> = {}) {
  const received: InboundMessage[] = [];
  const actions: InboundAction[] = [];
  const states: Parameters<ChannelSink["state"]>[0][] = [];
  const sink: ChannelSink = {
    message: async m => { received.push(m); },
    action: async a => { actions.push(a); },
    state: state => states.push(state),
    ...overrides,
  };
  return { sink, received, actions, states };
}

async function fixture(t: TestContext, overrides: Partial<FeishuConfig> = {},
  extras: Partial<FeishuOptions> = {}, start = true) {
  const server = new FakeFeishu();
  await server.start();
  t.after(() => server.stop());
  const dataDir = extras.dataDir ?? dir("adapter");
  const options = {
    dataDir, timeouts: { httpMs: 400, reconnectMs: 25 }, ...extras,
    config: { ...defaults, domain: server.url, ...overrides },
  };
  const adapter = createFeishuAdapter(options);
  t.after(() => adapter.stop());
  const observations = collect();
  if (start) {
    await adapter.start(observations.sink);
    assert.equal(observations.states.at(-1)?.status, "connected");
  }
  return { server, adapter, dataDir, options, ...observations };
}

test("真实 SDK 执行端点发现、分片拼帧、ACK 和 ping/pong，入站按 message_id 去重", async t => {
  const { server, adapter, received } = await fixture(t, { account: "work" });
  assert.equal(adapter.capabilities.idempotentSend, true);
  assert.deepEqual(adapter.capabilities.inbound, ["text", "image", "voice", "file"]);
  await until(() => server.pings > 0, "SDK ping");
  const input = {
    chatType: "group", content: { text: "@_user_1：还有 @_user_10" }, parent: "om_parent", root: "om_root", thread: "omt_topic",
    mentions: [{ key: "@_user_1", name: "PA", id: { open_id: BOT_ID } }, { key: "@_user_10", name: "李雷", id: { open_id: "ou_li" } }],
  };
  assert.equal((await server.push(message("om_one", input), 3)).code, 200);
  assert.equal((await server.push(message("om_one", { ...input, eventId: "event_duplicate" }))).code, 200);
  assert.equal((await server.push(message("om_app", { senderType: "app" }))).code, 200);
  await server.push(message("om_self", { sender: BOT_ID }));
  await server.push(envelope("im.message.recalled_v1", { message_id: "om_one" }, "recall"));
  await server.push(envelope("im.message.reaction.created_v1", {}, "reaction"));
  await until(() => received.length === 1);
  await delay(30);
  assert.deepEqual(received, [{
    id: "feishu:work:om_one", channel: "feishu", account: "work", conversation: "oc_test",
    isGroup: true, sender: { id: "ou_owner" }, at: new Date(1780000000123).toISOString(),
    text: "还有 @李雷", attachments: [], replyTo: "om_parent", threadId: "omt_topic", mentionedBot: true,
  }]);
});

test("SQLite WAL 落盘后才 ACK；写失败回 500，重推后成功", async t => {
  const { server, dataDir, received } = await fixture(t);
  const db = new DatabaseSync(join(dataDir, "feishu.sqlite"));
  t.after(() => db.close());
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  db.exec("CREATE TRIGGER fail_ingress BEFORE INSERT ON spool BEGIN SELECT RAISE(ABORT, 'test disk failure'); END");
  assert.equal((await server.push(message("om_retry_write"))).code, 500);
  assert.equal(received.length, 0);
  db.exec("DROP TRIGGER fail_ingress");
  assert.equal((await server.push(message("om_retry_write"))).code, 200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM spool").get()?.n, 1);
  await until(() => received.length === 1);
});

test("sink.message 拒绝后后台重试；同会话保序，其他会话先交付", async t => {
  const { server, adapter, sink } = await fixture(t, {}, { timeouts: { httpMs: 400, reconnectMs: 100 } }, false);
  const visits: string[] = [];
  let count = 0;
  await adapter.start({ ...sink, message: async m => {
    visits.push(m.text);
    if (m.text === "first" && count++ === 0) throw new Error("sink delayed");
  } });
  const one = message("om_first", { chat: "oc_one", content: { text: "first" } });
  assert.equal((await server.push(one)).code, 200);
  assert.equal((await server.push(message("om_next", { chat: "oc_one", content: { text: "next" } }))).code, 200);
  assert.equal((await server.push(message("om_other", { chat: "oc_other", content: { text: "other" } }))).code, 200);
  await until(() => visits.length === 4);
  assert.deepEqual(visits, ["first", "other", "first", "next"]);
});

test("重启接着处理未完成的 spool，七天内重复回调只确认", async t => {
  let now = Date.now();
  const { server, adapter, options, dataDir, sink } = await fixture(t, {}, { now: () => now }, false);
  let attempted = false;
  await adapter.start({ ...sink, message: async () => { attempted = true; throw new Error("sink rejected"); } });
  await server.push(message("om_restore"));
  await until(() => attempted);
  await adapter.stop();

  now += 1_000;
  const second = createFeishuAdapter(options);
  t.after(() => second.stop());
  const observations = collect();
  await second.start(observations.sink);
  await until(() => observations.received.length === 1);
  const db = new DatabaseSync(join(dataDir, "feishu.sqlite"));
  t.after(() => db.close());
  now += 7 * 86400_000 - 1000;
  await server.push(message("om_restore", { eventId: "replayed" }));
  await delay(30);
  assert.equal(observations.received.length, 1);
  assert.equal(typeof db.prepare("SELECT done FROM spool").get()?.done, "number");
});

test("机器人信息取不到时先降级，后台重取后识别群 @；父消息缺失时使用 root_id", async t => {
  const { server, adapter, received, sink } = await fixture(t, {},
    { timeouts: { httpMs: 450, reconnectMs: 100 } }, false);
  let canFindBot = false;
  server.fault = req => req.path.endsWith("/bot/v3/info") && !canFindBot ? { status: 503 } : undefined;
  await adapter.start(sink);
  const options = { content: { text: "@_1 帮我" }, root: "om_root", chatType: "group",
    mentions: [{ key: "@_1", name: "PA", id: { open_id: BOT_ID } }] };
  await server.push(message("om_unresolved", options));
  await until(() => received.length === 1);
  assert.equal(received[0].mentionedBot, false);
  assert.equal(received[0].text, "@PA 帮我");
  assert.equal(received[0].replyTo, "om_root");
  canFindBot = true;
  await until(() => server.requests.filter(req => req.path.endsWith("/bot/v3/info")).length >= 2);
  await delay(10);
  await server.push(message("om_resolved", options));
  await until(() => received.length === 2);
  assert.equal(received[1].mentionedBot, true);
  assert.equal(received[1].text, "帮我");
});

test("多种附件经资源接口流式落盘，净化文件名；富文本和卡片转为可读文字", async t => {
  const { server, received, dataDir } = await fixture(t);
  server.resources.set("img_post", { body: Buffer.from("png"), mime: "image/png", chunked: true });
  server.resources.set("document", { body: Buffer.from("file"), mime: "application/pdf", disposition: 'attachment; filename="../../report.pdf"' });
  server.resources.set("voice", { body: Buffer.from("ogg"), mime: "application/octet-stream" });
  server.resources.set("video", { body: Buffer.from("video"), mime: "video/mp4" });
  await server.push(message("om_post", { type: "post", content: { zh_cn: { title: "报告", content: [[
    { tag: "text", text: "你好", style: ["bold"] }, { tag: "a", text: "资料", href: "https://example.test" }, { tag: "img", image_key: "img_post" },
  ]] } } }));
  await server.push(message("om_file", { type: "file", content: { file_key: "document", file_name: "../folder/../../报告.pdf" } }));
  await server.push(message("om_audio", { type: "audio", content: { file_key: "voice" } }));
  await server.push(message("om_video", { type: "media", content: { file_key: "video" } }));
  await server.push(message("om_card", { type: "interactive", content: { header: { title: { content: "标题" } },
    body: { elements: [{ tag: "markdown", content: "卡片正文" }] } } }));
  for (const type of ["sticker", "location", "share_chat", "merge_forward"]) await server.push(message(`om_${type}`, { type }));
  await until(() => received.length === 9);
  assert.match(received[0].text, /\*\*报告\*\*[\s\S]*\*\*你好\*\*\[资料\]\(https:\/\/example.test\)\[图片\]/);
  assert.equal(received[1].attachments[0].name, "报告.pdf");
  assert.equal(received[2].attachments[0].mime, "audio/opus");
  assert.equal(received[3].attachments[0].kind, "file");
  assert.equal(received[4].text, "标题\n卡片正文");
  assert.deepEqual(received.slice(5).map(m => m.text), ["[表情包]", "[位置]", "[群名片]", "[合并转发]"]);
  for (const [index, body] of ["png", "file", "ogg", "video"].entries()) {
    const [attachment] = received[index].attachments;
    assert.ok(attachment.path.startsWith(join(dataDir, "files") + "/"));
    assert.equal(readFileSync(attachment.path, "utf8"), body);
  }
  assert.deepEqual(received.slice(1, 4).map(m => m.text), ["", "", ""]);
  const queries = server.requests.filter(req => req.path.includes("/resources/")).map(req => req.query.get("type"));
  assert.deepEqual(queries, ["image", "file", "file", "file"]);
});

test("附件声明大小和流式实际长度均受限，确定性下载失败只请求一次", async t => {
  const { server, received } = await fixture(t, { maxDownloadBytes: 1024 });
  server.resources.set("large-declared", { body: Buffer.alloc(2560), mime: "image/png" });
  server.resources.set("large-stream", { body: Buffer.alloc(2560), mime: "image/png", chunked: true });
  for (const key of ["large-declared", "large-stream", "missing"]) {
    const ack = await server.push(message(`om_${key}`, { type: "image", content: { image_key: key } }));
    assert.equal(ack.code, 200);
  }
  await until(() => received.length === 3);
  assert.equal(received[0].text, "《图片》2.5 KB，超过 1 KB，没有下载。");
  assert.equal(received[1].text, "《图片》超过 1 KB，没有下载。");
  assert.match(received[2].text, /下载失败/);
  assert.ok(received.every(m => m.attachments.length === 0));
  assert.equal(server.requests.filter(req => req.path.endsWith("/resources/missing")).length, 1);
});

test("100 MB 和 100 MiB 均可下载，超过默认 100 MiB 的文件说明实际大小与上限", async t => {
  const { server, received } = await fixture(t, { typingEmoji: false });
  const body = Buffer.alloc(100 * MiB, 0x6b);
  server.resources.set("100_mb", { body: body.subarray(0, 100_000_000), mime: "application/octet-stream" });
  server.resources.set("100_mib", { body, mime: "application/octet-stream" });
  server.resources.set("too_large", { body: Buffer.alloc(1), declaredBytes: 100 * MiB + 1, mime: "application/octet-stream",
    disposition: "attachment; filename=big.zip" });
  server.resources.set("much_larger", { body: Buffer.alloc(1), declaredBytes: 230 * MiB, mime: "application/octet-stream",
    disposition: "attachment; filename=xxx.zip" });
  for (const key of ["100_mb", "100_mib", "too_large", "much_larger"]) {
    assert.equal((await server.push(message(`om_${key}`, { type: "file", content: { file_key: key } }))).code, 200);
  }
  await until(() => received.length === 4);
  assert.deepEqual(received.slice(0, 2).map(m => statSync(m.attachments[0].path).size), [100_000_000, 104_857_600]);
  assert.equal(received[2].attachments.length, 0);
  assert.equal(received[2].text, "《big.zip》略大于 100 MB，没有下载。");
  assert.equal(received[3].attachments.length, 0);
  assert.equal(received[3].text, "《xxx.zip》230 MB，超过 100 MB，没有下载。");
});

test("文件名提示清洗 Markdown 和控制字符，语音与图片按类型补扩展名", async t => {
  const { server, received } = await fixture(t);
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  server.resources.set("extension_voice", { body: Buffer.from("OggS"), mime: "application/octet-stream",
    disposition: 'attachment; filename="yb7Fe5HHR6"' });
  server.resources.set("extension_magic", { body: png, mime: "application/octet-stream",
    disposition: "attachment; filename=imgkey" });
  server.resources.set("extension_mime", { body: Buffer.from("jpeg"), mime: "image/jpeg",
    disposition: "attachment; filename=picture" });
  server.resources.set("extension_existing", { body: Buffer.from("OggS"), mime: "application/octet-stream",
    disposition: "attachment; filename=existing.OPUS" });
  server.resources.set("extension_plain", { body: Buffer.from("file"), mime: "application/octet-stream",
    disposition: "attachment; filename=README" });
  const files = [
    ["audio", "extension_voice"], ["image", "extension_magic"], ["image", "extension_mime"],
    ["audio", "extension_existing"], ["file", "extension_plain"],
  ] as const;
  for (const [type, key] of files) {
    await server.push(message(`om_${key}`, { type, content: { [type === "image" ? "image_key" : "file_key"]: key } }));
  }
  const unsafe = "folder/报告\n<at id=all> [钓鱼](evil) `x`" + "长".repeat(100) + ".zip";
  server.fault = req => req.path.endsWith("/resources/fail_name") ? { status: 400, code: 234037 } : undefined;
  await server.push(message("om_fail_name", { type: "file", content: { file_key: "fail_name", file_name: unsafe } }));
  await until(() => received.length === files.length + 1);
  assert.deepEqual(received.slice(0, -1).map(m => m.attachments[0].name),
    ["yb7Fe5HHR6.ogg", "imgkey.png", "picture.jpg", "existing.OPUS", "README"]);
  assert.equal(received[0].attachments[0].mime, "audio/opus");
  assert.equal(received[1].attachments[0].mime, "image/png");
  const note = (received.at(-1) ?? assert.fail("Expected received.at")).text;
  assert.match(note, /《报告.*\\\[钓鱼\\\].*\.zip》下载失败.*飞书的 100 MB 下载上限/);
  assert.doesNotMatch(note, /\n|<at|folder\//);
  assert.ok(note.length < unsafe.length);
});

test("慢速 30 MiB 下载与上传可以超过 httpMs，普通接口仍按原时限", async t => {
  const { server, adapter, dataDir, received } = await fixture(t, { typingEmoji: false }, {
    timeouts: { httpMs: 110, stallMs: 450, reconnectMs: 25 },
  });
  const body = Buffer.alloc(30 * MiB, 0x65);
  server.resources.set("slow_30", { body, mime: "application/octet-stream", chunks: { bytes: 2 * MiB, delayMs: 72 } });
  const start = performance.now();
  await server.push(message("om_slow_30", { type: "file", content: { file_key: "slow_30" } }));
  await until(() => received.length === 1);
  assert.equal(statSync(received[0].attachments[0].path).size, 30 * MiB);
  assert.ok(performance.now() - start > 700);

  const path = join(dataDir, "outgoing_30");
  writeFileSync(path, "");
  truncateSync(path, 30 * MiB);
  server.uploadThrottle = { bytes: 2 * MiB, delayMs: 72 };
  const uploadAt = performance.now();
  const result = await adapter.send(output("slow_upload", "正文", { attachments: [
    { kind: "file", mime: "application/octet-stream", path, name: "outgoing.bin" },
  ] }));
  assert.equal(ids(result).length, 2);
  assert.ok(performance.now() - uploadAt > 650);
  assert.equal(server.uploadStarts, 1);
  assert.equal(server.published[0].type, "text");
  assert.equal(server.published[1].type, "file");
  server.fault = req => req.path === IM + "/messages" ? { pause: 290 } : undefined;
  assert.equal(reason(await adapter.send(output("short_http_timeout"))), "unknown");
});

test("下载体内停滞只再试一次，上传停读和等响应停滞都按 network 且未发正文", async t => {
  const warnings: string[] = [];
  const { server, adapter, dataDir, received } = await fixture(t, { typingEmoji: false }, {
    log: (_, message) => warnings.push(message), timeouts: { httpMs: 80, stallMs: 155, reconnectMs: 25 },
  });
  server.resources.set("stalled_body", { body: Buffer.from("body"), mime: "application/octet-stream", pause: 850,
    disposition: "attachment; filename=stalled.bin" });
  const started = performance.now();
  await server.push(message("om_stalled_body", { type: "file", content: { file_key: "stalled_body" } }));
  await until(() => received.length === 1);
  assert.match(received[0].text, /《stalled\.bin》下载失败.*网络或飞书服务/);
  assert.equal(server.requests.filter(req => req.path.endsWith("/resources/stalled_body")).length, 2);
  assert.ok(performance.now() - started < 700);
  assert.deepEqual(readdirSync(join(dataDir, "files", "1")), []);
  assert.equal(warnings.filter(line => line.includes("下载附件失败") && line.includes("timeout")).length, 2);

  const path = join(dataDir, "blocked");
  writeFileSync(path, "");
  truncateSync(path, 30 * MiB);
  const attached = { attachments: [{ path, kind: "file" as const, mime: "application/octet-stream" }] };
  server.uploadThrottle = { bytes: MiB, delayMs: 0, beforeMs: 850 };
  const blockedAt = performance.now();
  assert.equal(reason(await adapter.send(output("upload_no_reader", "正文不该发出", attached))), "network");
  assert.ok(performance.now() - blockedAt < 650);
  assert.equal(server.uploadStarts, 1);
  assert.equal(server.published.length, 0);
  server.uploadThrottle = undefined;
  truncateSync(path, MiB);
  server.fault = req => req.path === IM + "/files" ? { pause: 850 } : undefined;
  assert.equal(reason(await adapter.send(output("upload_no_response", "正文不该发出", attached))), "network");
  assert.equal(server.uploadStarts, 2);
  assert.equal(server.published.length, 0);
  assert.equal(warnings.filter(line => line === "飞书上传文件失败（timeout）。").length, 2);
});

test("传输保持字节进展也受总时限约束", async t => {
  const { server, received } = await fixture(t, { maxDownloadBytes: MiB, typingEmoji: false }, {
    timeouts: { httpMs: 200, stallMs: 650, reconnectMs: 25 },
  });
  t.mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    nativeSetTimeout(callback, ms && ms > 69_000 && ms <= 70_000 ? 225 : ms, ...args));
  server.resources.set("drip", { body: Buffer.alloc(35), mime: "application/octet-stream", chunks: { bytes: 1, delayMs: 40 } });
  const started = performance.now();
  await server.push(message("om_drip", { type: "file", content: { file_key: "drip" } }));
  await until(() => received.length === 1);
  assert.match(received[0].text, /下载失败/);
  assert.equal(received[0].attachments.length, 0);
  assert.equal(server.requests.filter(req => req.path.endsWith("/resources/drip")).length, 2);
  assert.ok(performance.now() - started < 1_100);
});

test("慢下载延时加表情并保持到交付，同会话保序、别的会话照常处理", async t => {
  const { server, adapter, received } = await fixture(t, {}, {
    timeouts: { httpMs: 200, stallMs: 500, reconnectMs: 25 },
  });
  t.mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    nativeSetTimeout(callback, ms === 60_000 ? 350 : ms, ...args));
  const chunks = { bytes: 1, delayMs: 90 };
  server.resources.set("typing_slow", { body: Buffer.alloc(21), mime: "application/octet-stream", chunks });
  server.resources.set("typing_fast", { body: Buffer.from("image"), mime: "image/png" });
  const file = (id: string, chat: string, key: string, chatType = "p2p", mentions?: object[]) =>
    message(id, { chat, chatType, mentions, type: "file", content: { file_key: key } });
  await server.push(file("om_download_typing", "oc_slow", "typing_slow"));
  await server.push(message("om_same_chat", { chat: "oc_slow" }));
  await server.push(message("om_other_chat", { chat: "oc_fast" }));
  await server.push(file("om_group_no_at", "oc_group_no_at", "typing_slow", "group"));
  await server.push(file("om_group_has_at", "oc_group_at", "typing_slow", "group", [{ key: "@_user_1", id: { open_id: BOT_ID } }]));
  await server.push(file("om_fast_file", "oc_fast_file", "typing_fast"));
  const additions = () => server.requests.filter(req => req.path.endsWith("/reactions") && req.method === "POST");
  const removals = () => server.requests.filter(req => req.path.includes("/reactions/") && req.method === "DELETE");
  await until(() => received.length === 2);
  assert.ok(received.every(m => m.conversation === "oc_fast" || m.conversation === "oc_fast_file"));
  assert.equal(additions().length, 0);
  await until(() => additions().length === 2);
  assert.deepEqual(additions().map(req => req.path).sort(), [
    `${IM}/messages/om_download_typing/reactions`, `${IM}/messages/om_group_has_at/reactions`,
  ]);
  await delay(410);
  assert.equal(removals().length, 0);
  assert.ok((await adapter.send(output("typing-held", "上一条的回复", { conversation: "oc_slow" }))).ok);
  assert.equal(removals().length, 0);
  await until(() => received.length === 6);
  assert.deepEqual(received.filter(m => m.conversation === "oc_slow").map(m => m.id.split(":").at(-1)),
    ["om_download_typing", "om_same_chat"]);
  await adapter.typing("oc_slow");
  assert.equal(additions().length, 2);
  assert.ok((await adapter.send(output("typing-reply", "附件已收到", { conversation: "oc_slow" }))).ok);
  await until(() => removals().some(req => req.path.includes("/om_download_typing/")));
  await until(() => server.reactions.size === 0);
});

test("下载失败仍移交且 typing 随回复移除，typingEmoji false 不加表情", async t => {
  const opts = { timeouts: { httpMs: 220, stallMs: 590, reconnectMs: 25 } };
  const { server, adapter, received } = await fixture(t, {}, opts);
  server.resources.set("stalls_twice", { body: Buffer.from("incomplete"), mime: "application/octet-stream", pause: 1_700 });
  const incoming = message("om_typing_failure", { type: "file", content: { file_key: "stalls_twice" } });
  await server.push(incoming);
  await until(() => server.reactions.size === 1);
  await until(() => received.length === 1);
  assert.match(received[0].text, /下载失败/);
  assert.equal(received[0].attachments.length, 0);
  await adapter.typing("oc_test");
  assert.equal(server.requests.filter(req => req.path.endsWith("/reactions")).length, 1);
  assert.ok((await adapter.send(output("typing-failed-reply"))).ok);
  assert.equal(server.reactions.size, 0);

  const disabled = await fixture(t, { typingEmoji: false }, opts);
  disabled.server.resources.set("stalls_twice", { body: Buffer.alloc(14), mime: "application/octet-stream",
    chunks: { bytes: 1, delayMs: 90 } });
  await disabled.server.push(incoming);
  await until(() => disabled.received.length === 1);
  assert.equal(disabled.received[0].attachments.length, 1);
  assert.equal(disabled.server.requests.filter(req => req.path.endsWith("/reactions")).length, 0);
});

test("停止立即中断下载和上传，重启清掉残片并从头下载", async t => {
  const { server, adapter, sink, dataDir, received } = await fixture(t, {}, {
    timeouts: { httpMs: 220, stallMs: 4_000, reconnectMs: 25 },
  });
  server.resources.set("restart_download", { body: Buffer.from("new complete file"), mime: "application/octet-stream", pause: 2_000 });
  await server.push(message("om_restart_download", { type: "file", content: { file_key: "restart_download" } }));
  const folder = join(dataDir, "files", "1");
  const partial = join(folder, ".0.partial");
  await until(() => existsSync(partial) && statSync(partial).size === 1);
  const path = join(dataDir, "upload_stopping");
  writeFileSync(path, "");
  truncateSync(path, 30 * MiB);
  server.uploadThrottle = { bytes: MiB, delayMs: 0, beforeMs: 2_000 };
  const sending = adapter.send(output("stop-upload", "正文", { attachments: [{ kind: "file", mime: "application/octet-stream", path }] }));
  await until(() => server.uploadStarts === 1);
  const stoppingAt = performance.now();
  await adapter.stop();
  assert.ok(performance.now() - stoppingAt < 800);
  assert.equal(reason(await sending), "network");
  assert.equal(received.length, 0);
  assert.equal(server.published.length, 0);
  assert.ok(!existsSync(partial));
  // A crash can bypass the normal stream cleanup.
  writeFileSync(partial, "abandoned bytes");
  writeFileSync(join(folder, "9-user.partial"), "valid file with that suffix");
  (server.resources.get("restart_download") ?? assert.fail("Expected server.resources.get")).pause = 0;
  await adapter.start(sink);
  await until(() => received.length === 1);
  assert.equal(readFileSync(received[0].attachments[0].path, "utf8"), "new complete file");
  assert.ok(!existsSync(partial));
  assert.ok(existsSync(join(folder, "9-user.partial")));
  assert.equal(server.requests.filter(req => req.path.endsWith("/resources/restart_download")).length, 2);
});

test("只清理成功移交满七天的附件目录，未移交的附件和未到期的文件保留", async t => {
  let now = Date.now();
  const { server, adapter, dataDir } = await fixture(t, { typingEmoji: false }, { now: () => now }, false);
  const folders = new Map<string, string>();
  const observer = collect({ message: async m => {
    if (!m.attachments.length) return;
    folders.set(m.conversation, dirname(m.attachments[0].path));
    if (m.conversation === "oc_pending") throw new Error("host not ready");
  } });
  await adapter.start(observer.sink);
  server.resources.set("prune_fixture", { body: Buffer.from("file"), mime: "application/octet-stream" });
  for (const chat of ["oc_older", "oc_pending"]) {
    await server.push(message(`om_${chat}`, { chat, type: "file", content: { file_key: "prune_fixture" } }));
  }
  const db = new DatabaseSync(join(dataDir, "feishu.sqlite"));
  t.after(() => db.close());
  await until(() => folders.size === 2 && db.prepare("SELECT done FROM spool WHERE conversation='oc_older'").get()?.done);
  now += 1;
  await server.push(message("om_newer", { chat: "oc_newer", type: "file", content: { file_key: "prune_fixture" } }));
  await until(() => folders.size === 3 && db.prepare("SELECT done FROM spool WHERE conversation='oc_newer'").get()?.done);
  const week = 7 * 24 * 60 * 60_000;
  now += week - 1;
  await adapter.stop();
  await adapter.start(observer.sink);
  await until(() => !existsSync((folders.get("oc_older") ?? assert.fail("Expected folders.get"))));
  assert.ok(existsSync((folders.get("oc_pending") ?? assert.fail("Expected folders.get"))));
  assert.ok(existsSync((folders.get("oc_newer") ?? assert.fail("Expected folders.get"))));
  assert.equal(db.prepare("SELECT 1 FROM spool WHERE conversation='oc_older'").get(), undefined);
});

test("通用响应 MIME 的图片仍可识别，JSON 文件也能原样下载", async t => {
  const { server, received } = await fixture(t);
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const document = Buffer.from('{"format":"fixture"}');
  server.resources.set("image_untyped", { body: png, mime: "application/octet-stream" });
  server.resources.set("json_file", { body: document, mime: "application/json" });
  await server.push(message("om_untyped", { type: "image", content: { image_key: "image_untyped" } }));
  await server.push(message("om_json", { type: "file", content: { file_key: "json_file" } }));
  await until(() => received.length === 2);
  assert.equal(received[0].attachments[0].mime, "image/png");
  assert.deepEqual(received.map(m => m.text), ["", ""]);
  assert.deepEqual(readFileSync(received[0].attachments[0].path), png);
  assert.deepEqual(readFileSync(received[1].attachments[0].path), document);
});

test("缺下载权限只请求一次，未影响长连接，补权限后只下载重发的消息", async t => {
  const warnings: string[] = [];
  const { server, adapter, received, states } = await fixture(t, {}, { log: (_, msg) => warnings.push(msg) });
  for (const scope of ["im:message", "im:message:readonly", "im:message.history:readonly"]) {
    server.permissions.delete(scope);
  }
  const image = { type: "image", content: { image_key: "private_image_key" } };
  server.resources.set("private_image_key", { body: Buffer.from("image"), mime: "image/png" });
  assert.equal((await server.push(message("om_denied_image", image))).code, 200);
  await until(() => received.length === 1);
  assert.equal(received[0].attachments.length, 0);
  assert.match(received[0].text, /缺少权限 im:message:readonly.*任一即可.*权限管理.*创建版本并发布.*请重发这条消息/);
  assert.doesNotMatch(received[0].text, /https:|Access denied|private_image_key/);
  assert.equal(states.at(-1)?.status, "connected");
  assert.match(states.at(-1)?.detail ?? "", /缺少权限 im:message:readonly/);
  assert.ok((await adapter.send(output("download-scope-independent", "text", { replyTo: "om_denied_image" }))).ok);
  assert.match(states.at(-1)?.detail ?? "", /im:message:readonly/);
  server.disconnect();
  await until(() => states.some(state => state.status === "reconnecting"));
  await until(() => states.at(-1)?.status === "connected");
  assert.match(states.at(-1)?.detail ?? "", /im:message:readonly/);

  server.permissions.add("im:message:readonly");
  assert.equal((await server.push(message("om_resent_image", image))).code, 200);
  await until(() => received.length === 2);
  assert.equal(received[1].text, "");
  assert.equal(readFileSync(received[1].attachments[0].path, "utf8"), "image");
  assert.deepEqual(states.at(-1), { status: "connected" });
  assert.equal(server.requests.filter(req => req.path.includes("/om_denied_image/resources/")).length, 1);
  assert.deepEqual(warnings.filter(line => line.includes("下载附件")), ["飞书下载附件失败（code=99991672，HTTP 400）。"]);
});

test("下载按平台错误区分原因，234019 和网络故障重试，网络码与超时有日志", async t => {
  const warnings: string[] = [];
  const { server, received } = await fixture(t, {}, { log: (_, msg) => warnings.push(msg),
    timeouts: { httpMs: 100, stallMs: 115, reconnectMs: 25 } });
  const cases = [
    [234038, /保密.*防泄密/], [234003, /不属于这条消息/], [234004, /机器人不在此群/],
    [234037, /100 MB/], [234009, /外部群/], [230110, /已被删除/],
  ] as const;
  const attempts = new Map<string, number>();
  server.fault = request => {
    if (!request.path.includes("/resources/")) return;
    const key = request.path.split("/").at(-1);
    assert.ok(key != null);
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    if (key === "transient") return attempt === 1 ? { status: 400, code: 234019 } : undefined;
    if (key === "network") return { drop: "before" };
    if (key === "timeout") return { pause: 250 };
    return { status: 400, code: Number(key) };
  };
  server.resources.set("transient", { body: Buffer.from("image"), mime: "image/png" });
  const keys = [...cases.map(([code]) => String(code)), "transient", "network", "timeout"];
  for (const key of keys) await server.push(message(`om_${key}`, { type: "image", content: { image_key: key } }));
  await until(() => received.length === keys.length);
  for (const [index, [code, detail]] of cases.entries()) {
    assert.match(received[index].text, detail);
    assert.equal(attempts.get(String(code)), 1);
    assert.equal(warnings.filter(line => line.includes(`code=${code}，HTTP 400`)).length, 1);
  }
  assert.equal(attempts.get("transient"), 2);
  assert.equal(received[6].attachments.length, 1);
  assert.ok(received.slice(7).every(msg => msg.attachments.length === 0 && /网络或飞书服务暂时不可用/.test(msg.text)));
  assert.ok((attempts.get("network") ?? assert.fail("Expected attempts.get")) >= 2);
  assert.equal(attempts.get("timeout"), 2);
  assert.ok(warnings.some(line => line.includes("ECONNRESET")));
  assert.equal(warnings.filter(line => line.includes("下载附件失败（timeout）")).length, 2);
});

test("飞书 HTTP 错误按端点推荐权限，支持旧错误体并丢弃敏感原文", async t => {
  const warnings: string[] = [];
  const { server, adapter } = await fixture(t, {}, { log: (level, msg) => {
    assert.equal(level, "warn");
    warnings.push(msg);
  } });
  const sendPath = "/open-apis/im/v1/messages";
  const cases = [
    { code: 99991672, error: { permission_violations: [
      { subject: "https://private.example/auth" }, { subject: "not a scope" }, { subject: "im:message" }, { subject: "im:message:send_as_bot" },
    ] }, message: "[im:ignored] raw fixture body https://private.example/auth", scope: "im:message:send_as_bot" },
    { code: 230027, message: "raw fixture body [https://private.example/auth, im:message, im:message:send_as_bot]", scope: "im:message:send_as_bot" },
    { code: 99991672, error: { permission_violations: [{ subject: "a".repeat(101) }] },
      message: "raw fixture body https://private.example/auth", scope: "im:message:send_as_bot" },
    { code: 99991668, message: "raw fixture body [im:message:send_as_bot]", scope: "im:message:send_as_bot" },
    { code: 403, error: { permission_violations: [{ subject: "im:message:update" }] },
      message: "raw fixture body https://private.example/auth", scope: "im:message:update" },
  ];
  for (const [index, entry] of cases.entries()) {
    server.fault = req => req.path === sendPath ? { ...entry, status: 400 } : undefined;
    const result = await adapter.send(output(`permission_${index}`, "private outgoing content"));
    assert.ok(!result.ok && result.reason === "auth");
    assert.ok(result.detail?.includes(`缺少权限 ${entry.scope}`));
    assert.doesNotMatch(result.detail ?? "", /private|https:|im:ignored/);
  }
  assert.deepEqual(warnings, cases.map(({ code }) => `飞书发送消息失败（code=${code}，HTTP 400）。`));
});

test("230027 无权限名单时保留歧义，99991668 无名单时刷新令牌且不报告缺 scope", async t => {
  const { server, adapter, states } = await fixture(t);
  server.fault = req => req.path === IM + "/messages" ? { status: 400, code: 230027 } : undefined;
  const denied = await adapter.send(output("permission-ambiguous"));
  assert.ok(!denied.ok && denied.reason === "auth");
  assert.match(denied.detail ?? "", /没有权限做这个操作.*外部群不支持/);
  assert.deepEqual(states.at(-1), { status: "connected" });
  let calls = 0;
  const tokens = server.tokens;
  server.fault = req => req.path === IM + "/messages" && ++calls === 1 ? { status: 400, code: 99991668 } : undefined;
  assert.ok((await adapter.send(output("permission-token-refresh"))).ok);
  assert.equal(server.tokens, tokens + 1);
  assert.equal(calls, 2);
  assert.deepEqual(states.at(-1), { status: "connected" });
});

test("假飞书按端点校验发、回、编辑、表情、上传和加急的权限", async t => {
  const warnings: string[] = [];
  const { server, adapter, dataDir, received, states } = await fixture(t, { urgent: "app" }, {
    log: (_, msg) => warnings.push(msg),
  });
  const textId = ids(await adapter.send(output("permission-edit-original")))[0];
  const cardId = ids(await adapter.send(output("permission-card-original", "初稿", { partial: true })))[0];
  await server.push(message("om_permission_recent"));
  await until(() => received.length === 1);
  server.permissions.clear();
  const deny = (result: SendResult, scope: string) => {
    assert.ok(!result.ok && result.reason === "auth");
    assert.ok(result.detail?.includes(`缺少权限 ${scope}`));
  };
  deny(await adapter.send(output("permission-send")), "im:message:send_as_bot");
  deny(await adapter.send(output("permission-reply", "reply", { replyTo: "om_permission_recent" })), "im:message:send_as_bot");
  deny(await adapter.edit("oc_test", textId, output("permission-edit", "定稿")), "im:message:send_as_bot");
  deny(await adapter.edit("oc_test", cardId, output("permission-card-edit", "定稿")), "im:message:send_as_bot");
  await adapter.typing("oc_test");
  const path = join(dataDir, "private-file-name");
  writeFileSync(path, "fixture");
  for (const kind of ["image", "file"] as const) {
    deny(await adapter.send(output(`permission-upload-${kind}`, "", { attachments: [
      { kind, path, name: "private-file-name", mime: "application/octet-stream" },
    ] })), "im:resource");
  }
  server.permissions.add("im:message:send_as_bot");
  assert.ok((await adapter.edit("oc_test", textId, output("permission-edit", "定稿"))).ok);
  assert.ok((await adapter.edit("oc_test", cardId, output("permission-card-edit", "定稿"))).ok);
  assert.ok((await adapter.send(output("permission-reply", "reply", { replyTo: "om_permission_recent" }))).ok);
  assert.ok((await adapter.send(output("permission-send"))).ok);
  server.permissions.add("im:resource:upload");
  for (const kind of ["image", "file"] as const) assert.ok((await adapter.send(output(`permission-upload-${kind}`, "", {
    attachments: [{ kind, path, name: "private-file-name", mime: "application/octet-stream" }],
  }))).ok);
  server.permissions.add("im:message.reactions:write_only");
  await adapter.typing("oc_test");
  assert.equal(server.reactions.size, 1);
  server.permissions.delete("im:message.reactions:write_only");
  assert.ok((await adapter.send(output("permission-delete-reaction"))).ok);
  assert.equal(server.reactions.size, 1);
  const approval = output("permission-urgent", "是否同意", { conversation: "ou_owner", presentation: { kind: "approval" } });
  assert.ok((await adapter.send(approval)).ok);
  assert.equal(server.urgentCalls.length, 0);
  assert.match(states.at(-1)?.detail ?? "", /缺少权限 im:message\.urgent（/);
  server.permissions.add("im:message.urgent:app_send");
  assert.ok((await adapter.send({ ...approval, key: "permission-urgent-fixed" })).ok);
  assert.equal(server.urgentCalls.length, 1);
  assert.match(states.at(-1)?.detail ?? "", /im:message\.reactions:write_only/);
  assert.doesNotMatch(states.at(-1)?.detail ?? "", /im:message\.urgent/);
  assert.deepEqual(warnings, ["发送消息", "回复消息", "编辑消息", "编辑消息", "添加表情", "上传图片", "上传文件", "删除表情", "应用内加急"]
    .map(operation => `飞书${operation}失败（code=99991672，HTTP 400）。`));
});

test("旧队列里已准备的纯语音移除占位，并保留原下载说明", async t => {
  const { server, adapter, options, dataDir, sink } = await fixture(t, {}, {}, false);
  await adapter.start({ ...sink, message: async () => { throw new Error("restart before delivery"); } });
  await server.push(message("om_legacy_audio", { type: "audio", content: { file_key: "absent" } }));
  const db = new DatabaseSync(join(dataDir, "feishu.sqlite"));
  try {
    await until(() => Boolean(db.prepare("SELECT prepared FROM spool WHERE prepared IS NOT NULL").get()));
    await adapter.stop();
    db.prepare("UPDATE spool SET prepared=json_set(prepared, '$.text', ?), due=0")
      .run("[语音]\n[附件下载失败，请在飞书原消息中查看]");
  } finally {
    db.close();
  }
  const restarted = createFeishuAdapter(options);
  t.after(() => restarted.stop());
  const observer = collect();
  await restarted.start(observer.sink);
  await until(() => observer.received.length === 1);
  assert.equal(observer.received[0].text, "[附件下载失败，请在飞书原消息中查看]");
  assert.equal(server.requests.filter(req => req.path.endsWith("/resources/absent")).length, 1);
});

test("新旧卡片回调先入队再返回收到；重复点击事件去重，sink.action 失败重试", async t => {
  const { server, adapter, sink, dataDir } = await fixture(t, {}, {}, false);
  const received: InboundAction[] = [];
  let calls = 0;
  await adapter.start({ ...sink, action: async action => {
    if (++calls === 1) throw new Error("action retry");
    received.push(action);
  } });
  const action = { value: { pa: 1, b: "approve" } };
  const modern = envelope("card.action.trigger", {
    action, context: { open_chat_id: "oc_flow", open_message_id: "om_card" }, operator: { open_id: "ou_owner" },
  }, "new-click");
  const legacy = { action, open_chat_id: "oc_flow", open_message_id: "om_card", open_id: "ou_owner",
    token: "fake-legacy-click", timestamp: "1780000000" };
  const ack = await server.push(modern);
  assert.deepEqual(ack, { code: 200, data: { toast: { type: "success", content: "收到" } } });
  const db = new DatabaseSync(join(dataDir, "feishu.sqlite"), { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT kind FROM spool").get()?.kind, "action");
  await server.push(modern);
  assert.deepEqual(await server.push(legacy), ack);
  await server.push(legacy);
  const unrelated = await server.push({ ...legacy, action: { value: { other: true } } });
  assert.equal(unrelated.data, undefined);
  await until(() => received.length === 2);
  assert.deepEqual(received[0], {
    id: `feishu:${APP_ID}:new-click`, channel: "feishu", account: APP_ID, conversation: "oc_flow",
    senderId: "ou_owner", at: new Date(1780000000000).toISOString(), messageId: "om_card", buttonId: "approve",
  });
  assert.match(received[1].id, /^feishu:cli_[0-9a-f]+:[0-9a-f]{40}$/);
  assert.equal(calls, 3);
  assert.equal(db.prepare("SELECT count(*) AS n FROM spool WHERE payload LIKE '%fake-legacy-click%'").get()?.n, 0);
});

test("错误 App Secret、应用禁用和 WebSocket 升级拒绝映射为 needs-login，其他拒绝为 failed", async t => {
  const { server, options } = await fixture(t, {}, {}, false);
  for (const [secret, code, upgrade, expected] of [
    ["fake-wrong", 0, 101, "needs-login"],
    [FAKE_SECRET, 10014, 101, "needs-login"],
    [FAKE_SECRET, 0, 403, "needs-login"],
    [FAKE_SECRET, 123456, 101, "failed"],
  ] as const) {
    server.discoveryCode = code;
    server.upgradeStatus = upgrade;
    const adapter = createFeishuAdapter({ ...options, config: { ...options.config, appSecret: secret } });
    t.after(() => adapter.stop());
    const { sink, states } = collect();
    await adapter.start(sink);
    assert.equal(states.at(-1)?.status, expected);
    assert.match(states.at(-1)?.detail ?? "", /飞书/);
    await adapter.stop();
  }
});

test("取 token、机器人信息、发现和握手失败各写一行脱敏日志", async t => {
  const warnings: string[] = [];
  const { server, adapter, sink, states } = await fixture(t, {}, {
    log: (_, msg) => warnings.push(msg), timeouts: { httpMs: 250, reconnectMs: 80 },
  }, false);
  server.discoveryCode = 1;
  let token = 0;
  let bot = 0;
  server.fault = req => {
    if (req.path.endsWith("/tenant_access_token/internal") && ++token === 1) {
      return { status: 503, code: 777, message: "sensitive fixture https://url.example" };
    }
    if (req.path.endsWith("/bot/v3/info") && ++bot === 1) return { status: 500, code: 778 };
  };
  await adapter.start(sink);
  assert.equal(states.at(-1)?.status, "reconnecting");
  server.discoveryCode = 0;
  server.upgradeStatus = 403;
  server.upgradeCode = 10014;
  await until(() => states.at(-1)?.status === "needs-login");
  await until(() => bot >= 2);
  assert.deepEqual(warnings.sort(), [
    "飞书获取令牌失败（code=777，HTTP 503）。",
    "飞书获取机器人信息失败（code=778，HTTP 500）。",
    "飞书长连接发现失败（code=1，HTTP 200）。",
    "飞书长连接握手失败（code=10014，HTTP 403）。",
  ].sort());
});

test("非标准但非空 App ID 交给平台验证，可连接及接收事件", async t => {
  const sample = "unusual-app-id";
  const { server, adapter, sink, received, states, options } = await fixture(t, { appId: sample }, {}, false);
  server.appId = sample;
  await adapter.start(sink);
  assert.equal(states.at(-1)?.status, "connected");
  await server.push(message("om_unusual"));
  await until(() => received.length === 1);
  assert.equal(received[0].id, "feishu:unusual-app-id:om_unusual");
  await adapter.stop();

  server.appId = APP_ID;
  const rejected = createFeishuAdapter(options);
  t.after(() => rejected.stop());
  await rejected.start(sink);
  assert.equal(states.at(-1)?.status, "needs-login");
  assert.match(states.at(-1)?.detail ?? "", /App ID 的格式较少见/);
  assert.equal(server.endpoints, 2);
});

test("重连忽略网关的退避配置，断线后重连并继续投递，stop 后可再次 start", async t => {
  const { server, adapter, sink, states, received } = await fixture(t);
  server.disconnect();
  await until(() => states.some(s => s.status === "reconnecting"));
  await until(() => states.filter(s => s.status === "connected").length === 2);
  await server.push(message("om_after_reconnect"));
  await until(() => received.length === 1);
  await adapter.stop();
  await until(() => server.ws.clients.size === 0);
  const before = server.endpoints;
  const statesBefore = states.length;
  await delay(120);
  assert.equal(server.endpoints, before);
  assert.equal(states.length, statesBefore);
  await adapter.start(sink);
  assert.equal(states.at(-1)?.status, "connected");
  await server.push(message("om_after_restart"));
  await until(() => received.length === 2);
});

test("网络启动失败会返回 reconnecting；端点恢复后在后台连接", async t => {
  const { server, adapter, sink, states } = await fixture(t, {}, {}, false);
  server.discoveryCode = 1;
  await adapter.start(sink);
  assert.equal(states.at(-1)?.status, "reconnecting");
  server.discoveryCode = 0;
  await until(() => states.at(-1)?.status === "connected");
});

test("WebSocket 握手超时写一行 timeout 日志，仍会重连", async t => {
  const warnings: string[] = [];
  const { server, adapter, sink, states } = await fixture(t, {}, {
    log: (_, msg) => warnings.push(msg), timeouts: { httpMs: 120, reconnectMs: 20 },
  }, false);
  server.holdUpgrade = true;
  await adapter.start(sink);
  assert.equal(states.at(-1)?.status, "reconnecting");
  assert.deepEqual(warnings, ["飞书长连接握手失败（timeout）。"]);
  server.holdUpgrade = false;
  await until(() => states.at(-1)?.status === "connected");
});

test("stop 取消尚未完成的 WebSocket 握手和重试，停止后无宿主回调", async t => {
  const warnings: string[] = [];
  const { server, adapter, sink, states } = await fixture(t, {}, {
    log: (_, msg) => warnings.push(msg), timeouts: { httpMs: 700, reconnectMs: 40 },
  }, false);
  server.holdUpgrade = true;
  const start = adapter.start(sink);
  await until(() => server.upgradeAttempts === 1);
  await adapter.stop();
  await start;
  await until(() => server.sockets.size === 0, "pending HTTP and upgrade sockets close");
  await delay(100);
  assert.equal(server.endpoints, 1);
  assert.deepEqual(states, []);
  assert.deepEqual(warnings, []);
});

test("发送分片持久化；部分失败后只补剩余；并发和重启后同 key 按原顺序返回", async t => {
  const { server, adapter, options } = await fixture(t);
  const long = output("parts", "**内容**\n\n" + ("长中文段\n".repeat(6_000)));
  let fail = 2;
  server.fault = req => req.path === IM + "/messages" && --fail === 0 ? { status: 429, headers: { "Retry-After": "2" } } : undefined;
  const first = await adapter.send(long);
  assert.equal(reason(first), "rate-limited");
  assert.equal(!first.ok && first.retryAfterMs, 2_000);
  assert.equal(server.messages.size, 1);
  const prior = urls(server).map(req => req.body.uuid);
  const results = await Promise.all([adapter.send(long), adapter.send({ ...long, text: "重复 key 使用原内容" })]);
  const sentIds = ids(results[0]);
  assert.ok(sentIds.length > 2);
  assert.deepEqual(ids(results[1]), sentIds);
  const reqs = urls(server);
  assert.equal(reqs.filter(req => req.body.uuid === prior[0]).length, 1);
  assert.equal(reqs.filter(req => req.body.uuid === prior[1]).length, 2);
  assert.ok(reqs.every(req => String(req.body.uuid).length < 51));
  await adapter.stop();
  const second = createFeishuAdapter(options);
  t.after(() => second.stop());
  await second.start(collect().sink);
  assert.deepEqual(ids(await second.send(long)), sentIds);
  assert.equal(urls(server).length, reqs.length);
});

test("服务端已处理后断连、HTTP 5xx 和超时均返回 unknown；相同 key 安全重试", async t => {
  const { server, adapter } = await fixture(t, {}, { timeouts: { httpMs: 175, reconnectMs: 20 } });
  for (const [key, fault] of [["dropped", { drop: "after" as const }], ["5xx", { status: 502 }],
    ["timeout", { pause: 350 }]] as const) {
    server.fault = req => req.path === IM + "/messages" ? fault : undefined;
    const result = await adapter.send(output(key));
    assert.equal(reason(result), "unknown");
    const uuid = urls(server).at(-1)?.body.uuid;
    server.fault = undefined;
    const [id] = ids(await adapter.send(output(key)));
    assert.equal(urls(server).at(-1)?.body.uuid, uuid);
    assert.equal(server.uuids.get(String(uuid))?.id, id);
    if (key === "timeout") await delay(200);
  }
  assert.equal(server.messages.size, 3);
});

test("未知已超过飞书去重期时不重发，重启之后仍保留判断", async t => {
  let now = Date.now();
  const { adapter, options, server, sink } = await fixture(t, {}, { now: () => now }, false);
  server.http.maxRequestsPerSocket = 1;
  await adapter.start(sink);
  server.now = () => now;
  server.fault = req => req.path.endsWith("/messages") ? { drop: "after" } : undefined;
  assert.equal(reason(await adapter.send(output("expired"))), "unknown");
  await adapter.stop();
  now += 3_600_000;
  const second = createFeishuAdapter(options);
  t.after(() => second.stop());
  await second.start(collect().sink);
  const result = await second.send(output("expired"));
  assert.equal(reason(result), "unknown");
  assert.match(!result.ok && result.detail || "", /一小时/);
  assert.equal(urls(server).length, 1);
});

test("ECONNREFUSED 和 DNS 建连失败返回 network，超过一小时的同 key 仍可发送", async t => {
  let now = Date.now();
  const { server, adapter, sink, states, options } = await fixture(t, {}, { now: () => now }, false);
  const port = Number(new URL(server.url).port);
  await server.stop();
  await adapter.start(sink);
  assert.equal(states.at(-1)?.status, "reconnecting");
  assert.equal(reason(await adapter.send(output("refused"))), "network");
  const restored = new FakeFeishu();
  await restored.start(port);
  t.after(() => restored.stop());
  now += 3_600_100;
  assert.equal(ids(await adapter.send(output("refused"))).length, 1);

  // Force a DNS lookup failure inside the test process with no external lookup.
  const axiosProxy = process.env.NO_PROXY;
  process.env.NO_PROXY = "*";
  t.after(() => { if (axiosProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = axiosProxy; });
  const lookup = dns.lookup;
  t.mock.method(dns, "lookup", (host: string, ...args: unknown[]) => {
    if (host !== "feishu.invalid") return Reflect.apply(lookup, dns, [host, ...args]);
    const callback = args.at(-1) as (error: NodeJS.ErrnoException) => void;
    queueMicrotask(() => callback(Object.assign(new Error("fake DNS failure"), { code: "ENOTFOUND" })));
  });
  const dnsAdapter = createFeishuAdapter({ ...options, dataDir: dir("dns"), config: { ...options.config, domain: "http://feishu.invalid" } });
  t.after(() => dnsAdapter.stop());
  await dnsAdapter.start(collect().sink);
  assert.equal(reason(await dnsAdapter.send(output("dns"))), "network");
});

test("回复可进话题；目标已撤回改普通发送且 UUID 不变；支持 open_id", async t => {
  const { server, adapter } = await fixture(t);
  ids(await adapter.send(output("thread", "话题更新", { replyTo: "om_thread", inThread: true, topic: "周报" })));
  ids(await adapter.send(output("quote", "普通引用", { replyTo: "om_quote" })));
  server.revoked.add("om_recalled");
  ids(await adapter.send(output("recalled", "原消息撤回", { replyTo: "om_recalled", conversation: "ou_owner" })));
  const [thread, quote, reply, fallback] = urls(server);
  assert.equal(thread.path, `${IM}/messages/om_thread/reply`);
  assert.equal(thread.body.reply_in_thread, true);
  assert.equal(quote.body.reply_in_thread, false);
  assert.equal(reply.body.uuid, fallback.body.uuid);
  assert.equal(fallback.body.receive_id, "ou_owner");
  assert.equal(fallback.query.get("receive_id_type"), "open_id");
});

test("飞书错误码映射、网关限流头、SDK token 过期重取一次和卡片降级", async t => {
  const { server, adapter } = await fixture(t);
  await until(() => server.requests.some(req => req.path.endsWith("/bot/v3/info")));
  const initial = server.tokens;
  server.token = "fake-refreshed";
  ids(await adapter.send(output("new-token")));
  assert.equal(server.tokens, initial + 1);

  for (const [code, kind] of [[230002, "unsupported"], [230013, "unsupported"], [99991672, "auth"], [10003, "auth"], [10014, "auth"], [99991661, "auth"], [99991663, "auth"]] as const) {
    server.fault = req => req.path.endsWith("/messages") ? { code, status: 400 } : undefined;
    assert.equal(reason(await adapter.send(output(`code-${code}`))), kind);
  }
  for (const code of [230020, 99991400]) {
    server.fault = req => req.path.endsWith("/messages") ? { code, headers: { "X-OGW-Ratelimit-Reset": "3" } } : undefined;
    const result = await adapter.send(output(`rate-${code}`));
    assert.equal(reason(result), "rate-limited");
    assert.equal(!result.ok && result.retryAfterMs, 3_000);
  }
  server.fault = req => req.body.msg_type === "interactive" ? { code: 230099, status: 400 } : undefined;
  const [id] = ids(await adapter.send(output("format", "**测试卡片**")));
  assert.equal(server.messages.get(id)?.type, "text");
  const [card, fallback] = urls(server).slice(-2);
  assert.equal(card.body.uuid, fallback.body.uuid);
});

test("默认及可配节流；同会话保序，应用全局间隔跨会话生效", async t => {
  const { server, adapter } = await fixture(t, { rateLimits: { appQps: 35 } });
  await Promise.all([
    adapter.send(output("one", "第一条")),
    adapter.send(output("two", "第二条")),
    adapter.send(output("other", "另一会话", { conversation: "oc_other" })),
  ]);
  const order = urls(server);
  assert.deepEqual(order.filter(req => req.body.receive_id === "oc_test").map(req => JSON.parse(String(req.body.content)).text), ["第一条", "第二条"]);
  assert.ok(order[1].at - order[0].at >= 20);
  const same = order.filter(req => req.body.receive_id === "oc_test");
  assert.ok(same[1].at - same[0].at >= 175);
});

test("上传按图片大小和 Opus 选择接口；已成功上传的分片只续发，审批加急一次", async t => {
  const { server, adapter, dataDir } = await fixture(t, { urgent: "app" });
  const path = (file: string, size?: number) => {
    const full = join(dataDir, file);
    writeFileSync(full, "fixture");
    if (size) truncateSync(full, size);
    return full;
  };
  const approval = output("attachments", "审批",
    { conversation: "ou_owner", presentation: { kind: "approval" }, attachments: [
      { kind: "image", path: path("small.png"), mime: "image/png" },
      { kind: "image", path: path("big.png", 10 * 1024 * 1024 + 1), mime: "image/png" },
      { kind: "voice", path: path("tone.ogg"), mime: "audio/opus" },
      { kind: "file", path: path("document.txt"), mime: "text/plain" },
    ] });
  server.fault = req => req.body.msg_type === "image" ? { status: 429 } : undefined;
  assert.equal(reason(await adapter.send(approval)), "rate-limited");
  server.fault = undefined;
  const sentIds = ids(await adapter.send(approval));
  assert.deepEqual(sentIds.map(id => server.messages.get(id)?.type), ["interactive", "image", "file", "audio", "file"]);
  assert.deepEqual(ids(await adapter.send(approval)), sentIds);
  const uploadReqs = server.requests.filter(req => req.path === IM + "/images" || req.path === IM + "/files");
  assert.equal(uploadReqs.length, 4);
  assert.match(uploadReqs[0].multipart.slice(0, 400), /name="image_type"[\s\S]*message[\s\S]*name="image"; filename="small\.png"/);
  assert.match(uploadReqs[1].multipart.slice(0, 400), /name="file_type"[\s\S]*stream[\s\S]*big\.png/);
  assert.match(uploadReqs[2].multipart.slice(0, 400), /name="file_type"[\s\S]*opus/);
  const urgent = server.requests.filter(req => req.path.endsWith("/urgent_app"));
  assert.equal(urgent.length, 1);
  assert.equal(urgent[0].path, `${IM}/messages/${sentIds[0]}/urgent_app`);
  assert.deepEqual(urgent[0].body.user_id_list, ["ou_owner"]);
  const oversized = await adapter.send(output("oversize", "", { attachments: [
    { kind: "file", path: path("huge.dat", 30 * MiB + 1), mime: "application/octet-stream" },
  ] }));
  assert.ok(!oversized.ok && oversized.reason === "unsupported");
  assert.equal(oversized.detail, "《huge.dat》略大于 30 MB，没有上传。");
});

test("发送前验证每个附件，路径缺失、目录和超大文件都不会发布正文或上传", async t => {
  const { server, adapter, dataDir } = await fixture(t);
  const good = join(dataDir, "valid.txt");
  const huge = join(dataDir, "huge.txt");
  writeFileSync(good, "fixture");
  writeFileSync(huge, "");
  truncateSync(huge, 30.5 * MiB);
  for (const [index, path] of [join(dataDir, "missing.txt"), dataDir, huge].entries()) {
    const result = await adapter.send(output("invalid-attachment-" + index, "正文", { attachments: [
      { kind: "file", path: good, mime: "text/plain" }, { kind: "file", path, mime: "text/plain" },
    ] }));
    assert.equal(reason(result), "unsupported");
    if (path === huge) assert.equal(!result.ok && result.detail, "《huge.txt》30.5 MB，超过 30 MB，没有上传。");
    assert.equal(urls(server).length, 0);
    assert.equal(server.requests.filter(req => req.path.endsWith("/files")).length, 0);
  }
});

test("附件上传 5xx、断线、超时均可安全重试，限流保留等待时间，正文等上传成功后才发", async t => {
  const { server, adapter, dataDir } = await fixture(t, {}, { timeouts: { httpMs: 120, stallMs: 120, reconnectMs: 30 } });
  const path = join(dataDir, "valid.txt");
  writeFileSync(path, "fixture");
  const input = output("upload-retry", "正文", { attachments: [{ kind: "file", path, mime: "text/plain" }] });
  for (const fault of [{ status: 503 }, { drop: "before" as const }, { pause: 200 }, { status: 200 }]) {
    server.fault = req => req.path.endsWith("/files") ? fault : undefined;
    assert.equal(reason(await adapter.send(input)), "network");
    assert.equal(urls(server).length, 0);
  }
  server.fault = req => req.path.endsWith("/files") ? { status: 429, headers: { "Retry-After": "2" } } : undefined;
  const rate = await adapter.send(input);
  assert.equal(reason(rate), "rate-limited");
  assert.equal(!rate.ok && rate.retryAfterMs, 2_000);
  assert.equal(urls(server).length, 0);
  server.fault = undefined;
  const sent = ids(await adapter.send(input));
  assert.deepEqual(sent.map(id => server.messages.get(id)?.type), ["text", "file"]);
});

test("流式 PATCH 等待最新内容生效，中间态合并，每条消息节流", async t => {
  const { server, adapter } = await fixture(t);
  const [id] = ids(await adapter.send(output("stream", "正在起草", { partial: true })));
  assert.equal(server.messages.get(id)?.type, "interactive");
  assert.equal(JSON.parse((server.messages.get(id) ?? assert.fail("Expected server.messages.get")).content).config.update_multi, true);
  const update = (text: string, partial: boolean) => adapter.edit("oc_test", id, output("edit", text, { partial }));
  const first = await update("first", true);
  assert.deepEqual(ids(first), [id]);
  const results = await Promise.all([update("old", true), update("middle", true), update("final", false), update("late", true)]);
  assert.ok(results.every(r => r.ok));
  const edits = editRequests(server, id);
  assert.equal(edits.length, 2);
  assert.ok(edits[1].at - edits[0].at >= 175);
  assert.equal(edits[1].method, "PATCH");
  assert.equal(JSON.parse((server.messages.get(id) ?? assert.fail("Expected server.messages.get")).content).body.elements[0].content, "final");
  assert.deepEqual(ids(await adapter.edit("oc_test", id, output("clear-final", ""))), [id]);
  assert.equal(JSON.parse((server.messages.get(id) ?? assert.fail("Expected server.messages.get")).content).body.elements[0].content.trim(), "");
});

test("文本保持 PUT 原类型，编辑到 20 次后返回 unsupported", async t => {
  const { server, adapter } = await fixture(t);
  const [id] = ids(await adapter.send(output("text-edit")));
  const change = (text: string, extra: Partial<OutboundMessage> = {}) => adapter.edit("oc_test", id, output("edit-text", text, extra));
  assert.equal(reason(await change("想换成卡片", { partial: true })), "unsupported");
  for (let index = 0; index < 20; index++) assert.equal((await change(`更新 ${index}`)).ok, true);
  assert.equal(reason(await change("第 21 次")), "unsupported");
  const requests = editRequests(server, id);
  assert.equal(requests.length, 20);
  assert.ok(requests.every(req => req.method === "PUT" && req.body.msg_type === "text"));
  assert.equal(server.messages.get(id)?.editCount, 20);
});

test("编辑结果未知时按 1 秒、2 秒退避，并用这段时间收到的定稿重试", async t => {
  const { server, adapter } = await fixture(t);
  const [id] = ids(await adapter.send(output("edit-ambiguous", "开始", { partial: true })));
  let fail = 2;
  server.fault = req => req.method === "PATCH" && fail-- > 0 ? { status: 503 } : undefined;
  const old = adapter.edit("oc_test", id, output("edit-1", "中间态", { partial: true }));
  await until(() => editRequests(server, id).length === 1);
  const final = adapter.edit("oc_test", id, output("edit-2", "定稿"));
  assert.ok((await Promise.all([old, final])).every(result => result.ok));
  const requests = editRequests(server, id);
  assert.deepEqual(requests.map(req => JSON.parse(String(req.body.content)).body.elements[0].content), ["中间态", "定稿", "定稿"]);
  assert.ok(requests[1].at - requests[0].at >= 980);
  assert.ok(requests[2].at - requests[1].at >= 1_980);
  assert.equal(JSON.parse((server.messages.get(id) ?? assert.fail("Expected server.messages.get")).content).body.elements[0].content, "定稿");
});

test("三次编辑结果未知后返回 unknown，旧版 SQLite 记录和重启都不会封锁后续编辑", async t => {
  const { server, adapter, dataDir, options } = await fixture(t);
  const [id] = ids(await adapter.send(output("edit-unknown", "开始", { partial: true })));
  server.fault = req => req.method === "PATCH" ? { status: 503 } : undefined;
  assert.equal(reason(await adapter.edit("oc_test", id, output("edit-unknown", "最终稿"))), "unknown");
  assert.equal(editRequests(server, id).length, 3);
  server.fault = undefined;
  assert.ok((await adapter.edit("oc_test", id, output("edit-next", "恢复后定稿"))).ok);
  await adapter.stop();
  const db = new DatabaseSync(join(dataDir, "feishu.sqlite"));
  db.exec("ALTER TABLE edits ADD COLUMN uncertain INTEGER NOT NULL DEFAULT 1");
  db.prepare("INSERT INTO edits VALUES(?, ?, 1, 1)").run(APP_ID, id);
  db.close();
  const restarted = createFeishuAdapter(options);
  t.after(() => restarted.stop());
  await restarted.start(collect().sink);
  assert.ok((await restarted.edit("oc_test", id, output("edit-restart", "重启后仍能编辑"))).ok);
});

test("普通定稿和仅带 topic 的短回复发文本，partial 即使在 text 模式也不会降级", async t => {
  const { server, adapter } = await fixture(t, { render: "text" });
  const [messageId] = ids(await adapter.send(output("short-final", "好，已经收到。", {
    topic: "项目进展", presentation: { kind: "reply" },
  })));
  assert.equal(server.messages.get(messageId)?.type, "text");
  server.fault = req => req.body.msg_type === "interactive" ? { code: 230099, status: 400 } : undefined;
  assert.equal(reason(await adapter.send(output("partial-format", "起草中", { partial: true }))), "unsupported");
  assert.equal(urls(server).filter(req => req.body.msg_type === "text").length, 1);
});

test("已有富文本发送记录按 post 类型 PUT，保留 Markdown 结构", async t => {
  const { server, adapter, dataDir } = await fixture(t);
  const [id] = ids(await adapter.send(output("existing-post")));
  const db = new DatabaseSync(join(dataDir, "feishu.sqlite"));
  db.prepare("UPDATE parts SET msg_type='post' WHERE message_id=?").run(id);
  db.close();
  (server.messages.get(id) ?? assert.fail("Expected server.messages.get")).type = "post";
  const edited = await adapter.edit("oc_test", id, output("edit-post", "**富文本**"));
  assert.deepEqual(ids(edited), [id]);
  const [request] = editRequests(server, id);
  assert.equal(request.method, "PUT");
  assert.equal(request.body.msg_type, "post");
  assert.deepEqual(JSON.parse(String(request.body.content)), { zh_cn: { content: [[{ tag: "md", text: "**富文本**" }]] } });
});

test("typing 使用最新入站消息，只加一次，发出回复或 60 秒后移除", async t => {
  const { server, adapter, received } = await fixture(t);
  await server.push(message("om_typing_1"));
  await server.push(message("om_typing_2"));
  await until(() => received.length === 2);
  await Promise.all([adapter.typing("oc_test"), adapter.typing("oc_test")]);
  assert.equal(server.reactions.size, 1);
  const additions = () => server.requests.filter(req => req.method === "POST" && req.path.endsWith("/reactions"));
  assert.equal(additions().length, 1);
  assert.equal(additions()[0].path, `${IM}/messages/om_typing_2/reactions`);
  assert.deepEqual(additions()[0].body.reaction_type, { emoji_type: "Typing" });
  ids(await adapter.send(output("typing-clears")));
  assert.equal(server.reactions.size, 0);
  t.mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    nativeSetTimeout(callback, ms === 60_000 ? 40 : ms, ...args));
  await adapter.typing("oc_test");
  assert.equal(additions().length, 2);
  await until(() => server.reactions.size === 0, "typing expiry");
  await adapter.typing("oc_test");
  assert.equal(server.reactions.size, 1);
  await adapter.stop();
  assert.equal(server.reactions.size, 0);
});

test("DSH 薄插件按约定注册、报告缺失和卸载；兼容旧 host 的服务形状", async () => {
  assert.equal(name, "pa-imgateway-feishu");
  assert.deepEqual(inject, ["paImGateway"]);
  const root = dir("plugin");
  const data = join(root, "pa-imgateway", "feishu");
  const notes: string[] = [];
  const effects: Array<() => void | Promise<void>> = [];
  const contract: Parameters<typeof apply>[0] = {
    paImGateway: {
      unavailable: (id, detail) => {
        notes.push(`${id} ${detail}`);
        return () => { notes.push("unavailable removed"); };
      },
      register: adapter => {
        assert.equal(adapter.id, "feishu");
        notes.push("registered");
        return () => { notes.push("unregistered"); };
      },
    },
    effect: create => effects.push(create()),
  };
  apply(contract, { dataDir: root });
  assert.match(notes[0], /feishu.*config\.json/);
  await effects.pop()?.();
  assert.equal(notes.at(-1), "unavailable removed");
  const { unavailable, ...legacy } = contract.paImGateway;
  assert.doesNotThrow(() => apply({ ...contract, paImGateway: legacy }, { dataDir: root }));
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ appId: APP_ID, appSecret: FAKE_SECRET }), { mode: 0o600 });
  apply(contract, { dataDir: root });
  assert.equal(notes.at(-1), "registered");
  await effects.pop()?.();
  assert.equal(notes.at(-1), "unregistered");
});

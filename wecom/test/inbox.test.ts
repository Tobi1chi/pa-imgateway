import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWeComAdapter } from "../src/index.ts";
import { encrypted, group, rig, send, subscribe, until } from "./fake.ts";

const welcome = "aibot_respond_welcome_msg";

test("start 不等待认证，心跳漏回执后无限重连，被顶下线后停住", async t => {
  const r = await rig(t, { timings: { heartbeatMs: 15 } }, false);
  let subscriptions = 0;
  let heartbeat = false;
  r.fake.configure(frame => {
    if (frame.cmd === subscribe) {
      subscriptions++;
      return { delay: subscriptions === 1 ? 50 : 0 };
    }
    if (frame.cmd === "ping" && !heartbeat) return { drop: true };
  });
  await r.start(false);
  assert.equal(r.states.length, 0);
  await until(() => r.states[0]?.status === "connected");
  await until(() => subscriptions >= 3);
  heartbeat = true;
  await until(() => r.states.at(-1)?.status === "connected");
  r.fake.event("disconnected_event");
  await until(() => r.states.at(-1)?.status === "failed");
  assert.match(((r.states.at(-1) ?? assert.fail("Expected r.states.at")).detail ?? assert.fail("Expected r.states.at")), /另一个程序.*重启 PA/);
  const connections = subscriptions;
  await delay(100);
  assert.equal(subscriptions, connections);
  await r.adapter.stop();
  await r.adapter.stop();
  await r.start();
  assert.ok(subscriptions > connections);
});

test("凭证错误慢重试并净化日志，其他订阅错误指数重试", async t => {
  const logs: string[] = [];
  const r = await rig(t, { log: (_, line) => logs.push(line), timings: { authRetryMs: 120 } }, false);
  let attempts = 0;
  r.fake.configure(frame => {
    if (frame.cmd !== subscribe) return;
    attempts++;
    if (attempts <= 2) return { code: 853000, message: r.options.secret };
    if (attempts === 3) return { code: 40058 };
  });
  await r.start(false);
  await until(() => r.states[0]?.status === "needs-login");
  await delay(35);
  assert.equal(attempts, 1);
  await until(() => r.states.at(-1)?.status === "connected");
  assert.deepEqual(r.states.map(state => state.status), ["needs-login", "reconnecting", "connected"]);
  assert.match((r.states[0].detail ?? assert.fail("Expected r.states")), /Bot ID 和 Secret/);
  assert.ok(logs.every(line => !line.includes(r.options.secret)));
});

test("欢迎语一次，feedback 和 compat_info 不进网关", async t => {
  const logs: string[] = [];
  const r = await rig(t, { welcome: "欢迎", log: (_, line) => logs.push(line) });
  const enter = { msgid: "welcome-1" };
  r.fake.event("enter_chat", {}, enter);
  r.fake.event("enter_chat", {}, enter);
  r.fake.event("feedback_event");
  r.fake.message("compat", "这里不应出现在日志里", { compat_info: {} });
  await until(() => r.fake.requests(welcome).length);
  await until(() => logs.some(line => line.includes("兼容性消息")));
  assert.equal(r.fake.requests(welcome).length, 1);
  assert.equal(r.fake.requests(welcome)[0].body.text.content, "欢迎");
  assert.ok(logs.every(line => !line.includes("这里不应出现在日志里")));
  assert.deepEqual(r.messages, []);
  assert.deepEqual(r.actions, []);
});

test("可以关闭 enter_chat 欢迎语", async t => {
  const r = await rig(t, { welcome: "" });
  r.fake.event("enter_chat");
  r.fake.message("after");
  await until(() => r.messages.length);
  assert.equal(r.fake.requests(welcome).length, 0);
});

test("按会话顺序重试，不同会话和卡片点击可以先到网关", async t => {
  let hold = true;
  const r = await rig(t, {}, true, { async message(m) {
    if (m.id.endsWith(":first") && hold) throw new Error("test sink unavailable");
  } });
  r.fake.message("first");
  r.fake.message("second");
  r.fake.message("other", "别的会话", group);
  r.fake.event("template_card_event", { event_key: "button.x", task_id: "missing-task" });
  await until(() => r.messages.some(m => m.id.endsWith(":other")));
  await until(() => r.actions.length);
  assert.equal(r.actions[0].messageId, "missing-task");
  assert.equal(r.actions[0].buttonId, "button.x");
  assert.ok(!r.messages.some(m => m.id.endsWith(":second")));
  await until(() => r.messages.filter(m => m.id.endsWith(":first")).length >= 2);
  hold = false;
  await until(() => r.messages.some(m => m.id.endsWith(":second")));
  assert.equal(r.messages.filter(m => m.id.endsWith(":second")).length, 1);
});

test("stop 后重建适配器补投，处理后清正文并持久排重", async t => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const r = await rig(t, {}, true, { async message() { await pending; } });
  r.fake.message("survive", "重启还在");
  await until(() => r.messages.length);
  assert.equal(statSync(r.dataDir).mode & 0o777, 0o700);
  await r.adapter.stop();
  release();

  const restored = createWeComAdapter(r.options);
  t.after(() => restored.stop());
  let connected = false;
  const replay: string[] = [];
  await restored.start({ async message(m) { replay.push(m.text); }, async action() {},
    state(s) { connected = s.status === "connected"; } });
  await until(() => connected && replay.length);
  r.fake.message("survive", "不应该再次投递");
  r.fake.message("barrier", "新消息");
  await until(() => replay.length === 2);
  assert.deepEqual(replay, ["重启还在", "新消息"]);
  const db = new DatabaseSync(join(r.dataDir, "state.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT payload, ready, done FROM inbox WHERE id = ?").get("wecom:fixture:survive");
    assert.equal(row?.payload, null);
    assert.equal(row?.ready, null);
    assert.ok(Number(row?.done) > Date.now() - 7 * 86_400_000);
  } finally {
    db.close();
  }
});

test("混合、引用、语音、未知类型、视频，附件解密和下载失败照常交付", async t => {
  const r = await rig(t, { maxDownloadBytes: 64, botName: "我的 帮手" });
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const video = Buffer.from("....ftypisom");
  const file = encrypted(png);
  const movie = encrypted(video);
  let downloads = 0;
  let missing = 0;
  r.fake.serve((req, res) => {
    if (req.url === "/media") {
      downloads++;
      res.setHeader("Content-Disposition", "attachment; filename*=UTF-8''..%2F%E5%9B%BE.png");
      res.end(file.data);
    } else if (req.url === "/movie") {
      res.end(movie.data);
    } else if (req.url === "/large") {
      res.writeHead(200, { "Content-Length": 999 }).end(Buffer.alloc(999));
    } else {
      missing++;
      res.writeHead(404).end();
    }
  });
  const url = (path: string) => r.fake.httpUrl + path;
  r.fake.message("mixed", "", { msgtype: "mixed", create_time: 1_700_000_000, mixed: { msg_item: [
    { msgtype: "text", text: { content: "一" } }, { msgtype: "image", image: { url: url("/media"), aeskey: file.key } },
    { msgtype: "text", text: { content: "二" } },
  ] }, quote: { msgtype: "mixed", mixed: { msg_item: [
    { msgtype: "text", text: { content: "引用\n第二行" } }, { msgtype: "file", file: { url: url("/media"), aeskey: file.key } },
  ] } } });
  r.fake.message("movie", "", { msgtype: "video", video: { url: url("/movie"), aeskey: movie.key } });
  r.fake.message("large", "", { msgtype: "file", file: { url: url("/large"), filename: "太大.zip" } });
  r.fake.message("missing", "", { msgtype: "image", image: { url: url("/missing") } });
  r.fake.message("voice", "", { msgtype: "voice", voice: { content: "转写" } });
  r.fake.message("voice-empty", "", { msgtype: "voice", voice: {} });
  r.fake.message("unknown", "", { msgtype: "future" });
  r.fake.message("group", "@我的 帮手　你好", group);
  await until(() => r.messages.length === 8);
  const get = (id: string) => r.messages.find(m => m.id === `wecom:fixture:${id}`) ?? assert.fail("missing fixture message " + id);
  assert.equal(get("mixed").text, "> 引用\n> 第二行\n> [文件]\n\n一\n二");
  assert.equal(get("mixed").at, "2023-11-14T22:13:20.000Z");
  const [image, quoteFile] = get("mixed").attachments;
  assert.notEqual(image.path, quoteFile.path);
  assert.equal(image.name, "图.png");
  assert.equal(image.mime, "image/png");
  assert.equal(quoteFile.kind, "file");
  assert.deepEqual(readFileSync(image.path), png);
  assert.equal(downloads, 2);
  assert.equal(get("movie").attachments[0].mime, "video/mp4");
  assert.equal(get("movie").attachments[0].kind, "file");
  assert.match(get("large").text, /太大.zip超过下载上限.*重新发送/);
  assert.match(get("missing").text, /图片下载失败.*重新发送/);
  assert.equal(missing, 3);
  assert.equal(get("voice").text, "转写");
  assert.deepEqual(get("voice").attachments, []);
  assert.match(get("voice-empty").text, /未提供转写/);
  assert.match(get("unknown").text, /future/);
  assert.deepEqual({ ...get("group"), at: undefined }, {
    id: "wecom:fixture:group", channel: "wecom", account: "fixture", conversation: "group:room",
    at: undefined, isGroup: true, mentionedBot: true, sender: { id: "reader" }, text: "你好", attachments: [],
  });
});

test("慢媒体不挡心跳和其他会话，已经下载的文件在投递重试时复用", async t => {
  let tries = 0;
  let requests = 0;
  let release = () => {};
  const r = await rig(t, { timings: { heartbeatMs: 20 } }, true, { async message(m) {
    if (m.id.endsWith(":slow") && tries++ < 2) throw new Error("temporary");
  } });
  const data = encrypted(Buffer.from("test file"));
  r.fake.serve((_, res) => { requests++; release = () => res.end(data.data); });
  r.fake.message("slow", "", { msgtype: "file", file: { url: r.fake.httpUrl, aeskey: data.key } });
  r.fake.message("other", "先处理", group);
  await until(() => requests && r.messages.find(m => m.isGroup));
  assert.equal(r.messages.length, 1);
  await until(() => r.fake.requests("ping").length >= 2);
  release();
  await until(() => tries === 3);
  assert.equal(requests, 1);
  const files = r.messages.filter(m => m.id.endsWith(":slow")).map(m => m.attachments[0].path);
  assert.equal(new Set(files).size, 1);
  assert.equal(r.fake.requests(send).length, 0);
});

test("普通 filename 还原百分号编码和原始 UTF-8，非法编码保持原样", async t => {
  const r = await rig(t);
  const names = [
    "%E6%8A%A5%E5%91%8A.pdf",
    Buffer.from("账单.pdf").toString("latin1"),
    "%zz.pdf",
    "..%2F%E9%99%84%E4%BB%B6.pdf",
  ];
  const file = encrypted(Buffer.from("%PDF-1.7 test"));
  r.fake.serve((request, response) => {
    const index = Number(request.url?.slice(1));
    const filename = names[index];
    if (index === 1) {
      // ServerResponse can transcode non-ASCII header strings. Send the raw fixture bytes.
      const headers = Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${file.data.length}\r\n` +
        `Content-Disposition: attachment; filename="${filename}"\r\nConnection: close\r\n\r\n`, "latin1");
      request.socket.end(Buffer.concat([headers, file.data]));
      return;
    }
    response.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    response.end(file.data);
  });
  for (const index of names.keys()) {
    r.fake.message(`filename-${index}`, "", { msgtype: "file",
      file: { url: r.fake.httpUrl + "/" + index, aeskey: file.key } });
  }
  await until(() => r.messages.length === names.length);
  assert.deepEqual(r.messages.map(m => m.attachments[0].name), ["报告.pdf", "账单.pdf", "%zz.pdf", "附件.pdf"]);
});

test("单条入站写库失败记 error，省略原文与数据库错误，下一条照常处理", async t => {
  const errors: string[] = [];
  const r = await rig(t, { log(level, line) { if (level === "error") errors.push(line); } });
  const db = new DatabaseSync(join(r.dataDir, "state.db"));
  try {
    db.exec(`CREATE TRIGGER fixture_inbox_error BEFORE INSERT ON inbox
      WHEN NEW.id = 'wecom:fixture:throw-inbox'
      BEGIN SELECT RAISE(ABORT, 'inner-fixture-marker'); END`);
  } finally {
    db.close();
  }
  r.fake.message("throw-inbox", "正文标记");
  r.fake.message("next-inbound", "照常投递");
  await until(() => r.messages.length);
  assert.deepEqual(errors, ["企业微信入站回调处理失败。"]);
  assert.equal(r.messages[0].text, "照常投递");
});

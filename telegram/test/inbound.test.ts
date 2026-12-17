import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Store } from "../src/core/store.ts";
import { bot, callback, eventually, fakeConnect, fixture, group, ok, outgoing, reject, sink, untilClosed, update } from "./fake.ts";

test("拒绝时原位重试，先回答本批按钮，按顺序确认并用持久化 offset 重启", async t => {
  const { api, adapter } = await fixture(t);
  const first = adapter();
  const input = sink();
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  let attempts = 0;
  input.consumer.message = async message => {
    if (message.text === "一") {
      if (++attempts === 1) throw new Error("mock consumer failed");
      await gate.promise;
    }
    order.push(message.text);
  };
  input.consumer.action = async action => { order.push(action.buttonId); };
  const ignored = update(4, { text: undefined, forum_topic_created: { name: "话题", icon_color: 7322096 }, chat: group });
  api.add(callback(3, "p:approve"), ignored, update(2, { text: "二" }), update(1, { text: "一" }));
  await first.start(input.consumer);
  const answer = await eventually(() => api.log("answerCallbackQuery")[0]);
  assert.deepEqual(answer.body, { callback_query_id: "callback-3" });
  await eventually(() => attempts === 2);
  assert.deepEqual(order, []);
  assert(api.log("getUpdates").every(call => call.body.offset === undefined));
  assert.deepEqual(api.log("deleteWebhook")[0].body, { drop_pending_updates: false });
  assert.deepEqual(api.log("getUpdates")[0].body.allowed_updates, ["message", "callback_query"]);
  gate.resolve();
  await eventually(() => api.log("getUpdates").some(call => call.body.offset === 5));
  assert.deepEqual(order, ["一", "二", "approve"]);
  await first.stop();

  const after = api.calls.length;
  // Force the fake server to replay an already completed ID.
  api.hooks.set("getUpdates", (call, res) => {
    if (call.body.offset === 5) ok(res, [update(2, { text: "重复" }), update(5, { text: "重启后" })]);
    else return api.respond(call, res);
  });
  const restarted = adapter();
  const nextSink = sink();
  await restarted.start(nextSink.consumer);
  await eventually(() => nextSink.messages.length);
  assert.deepEqual(nextSink.messages.map(message => message.text), ["重启后"]);
  assert.equal(api.calls.slice(after).find(call => call.method === "getUpdates")?.body.offset, 5);
});

test("不同 Bot 的 offset 隔离，旧 offset 在六天闲置后失效", async t => {
  const { api, adapter, stateDir } = await fixture(t);
  const store = new Store(stateDir);
  store.saveCursor(String(bot.id), { offset: 900, seen: Date.now() - 6 * 86_400_000 - 1 });
  store.saveCursor("777", { offset: 42, seen: Date.now() });
  store.close();
  api.add(update(3, { text: "新的一周" }));
  const first = adapter();
  const input = sink();
  await first.start(input.consumer);
  await eventually(() => input.messages.length);
  assert.equal(input.messages[0].text, "新的一周");
  assert.equal(api.log("getUpdates")[0].body.offset, undefined);
  await eventually(() => api.log("getUpdates").some(call => call.body.offset === 4));
  await first.stop();

  const before = api.log("getUpdates").length;
  api.identity.id = 777;
  api.updates = [update(42)];
  const other = adapter({ token: "777:fake_rota" });
  const next = sink();
  await other.start(next.consumer);
  await eventually(() => next.messages.length);
  assert.equal(next.messages[0].id, "telegram:777:72:42");
  assert.equal(api.log("getUpdates")[before].body.offset, 42);
});

test("运行中跨过闲置窗口时去掉旧 offset 并接收回绕后的低 ID", async t => {
  const { api, adapter } = await fixture(t);
  let jump = 0;
  const timestamp = Date.now;
  t.mock.method(Date, "now", () => timestamp() + jump);
  let held = false;
  const gate = Promise.withResolvers<void>();
  api.hooks.set("getUpdates", async (call, res) => {
    if (call.body.offset === 801 && !held) {
      held = true;
      await gate.promise;
      if (!res.destroyed) ok(res, []);
      return;
    }
    await api.respond(call, res);
  });
  api.add(update(800));
  const channel = adapter();
  const input = sink();
  await channel.start(input.consumer);
  await eventually(() => held);
  jump = 6 * 86_400_000 + 1000;
  api.updates = [update(11, { text: "新 ID" })];
  gate.resolve();
  await eventually(() => input.messages.length === 2);
  assert.equal(input.messages[1].text, "新 ID");
  const polls = api.log("getUpdates");
  const old = polls.findIndex(call => call.body.offset === 801);
  assert.equal(polls[old + 1].body.offset, undefined);
});

test("相册跨批合并，夹在中间的消息处理完才一起确认", async t => {
  const { api, adapter } = await fixture(t);
  api.files.set("largest", "照片内容");
  api.files.set("document", "文件内容");
  const photo = update(11, { chat: group, is_topic_message: true, message_thread_id: 8, text: undefined,
    caption: "第一张", media_group_id: "album", photo: [
      { file_id: "tiny", file_unique_id: "t", width: 2, height: 2 },
      { file_id: "largest", file_unique_id: "l", width: 100, height: 100 },
    ],
  });
  api.add(photo);
  const more = update(13, { chat: group, is_topic_message: true, message_thread_id: 8, text: undefined,
    caption: "第二张", media_group_id: "album", document: {
      file_id: "document", file_unique_id: "d", file_name: "../图\r片.png", mime_type: "image/png",
    },
  });
  let initial = true;
  api.hooks.set("getUpdates", async (call, res) => {
    await api.respond(call, res);
    if (initial) {
      initial = false;
      api.add(update(12, { text: "插入消息" }), more);
    }
  });
  const channel = adapter();
  const input = sink();
  const gate = Promise.withResolvers<void>();
  const consume = input.consumer.message;
  input.consumer.message = async message => {
    if (message.text === "插入消息") await gate.promise;
    await consume(message);
  };
  await channel.start(input.consumer);
  const album = await eventually(() => input.messages[0]);
  assert.equal(album.id, "telegram:321:-900:11");
  assert.equal(album.conversation, "-900:8");
  assert.equal(album.threadId, "8");
  assert.equal(album.text, "第一张\n第二张");
  assert.deepEqual(album.attachments.map(file => [file.kind, file.mime, file.name]),
    [["image", "image/jpeg", "照片.jpg"], ["image", "image/png", "图_片.png"]]);
  assert.deepEqual(await Promise.all(album.attachments.map(file => readFile(file.path, "utf8"))), ["照片内容", "文件内容"]);
  assert.deepEqual(api.log("getFile").map(call => call.body.file_id), ["largest", "document"]);
  assert.equal((await stat(join(album.attachments[0].path, ".."))).mode & 0o777, 0o700);
  assert.equal((await stat(album.attachments[0].path)).mode & 0o777, 0o600);
  assert(api.log("getUpdates").every(call => call.body.offset === undefined));
  gate.resolve();
  await eventually(() => api.log("getUpdates").some(call => call.body.offset === 14));
  assert.deepEqual(input.messages.map(message => message.text), ["第一张\n第二张", "插入消息"]);
  assert(!api.log("getUpdates").some(call => call.body.offset === 12 || call.body.offset === 13));
});

test("翻译转发、隐藏链接、匿名管理员、群话题、提及和各种用户内容", async t => {
  const { api, adapter } = await fixture(t);
  const anonymous = { id: -4, type: "channel" as const, title: "管理员" };
  const topic = { ...(update(1, { chat: group, text: undefined,
    forum_topic_created: { name: "话题", icon_color: 7322096 },
  }).message ?? assert.fail("Expected update")), reply_to_message: undefined };
  const botReply = { ...(update(2).message ?? assert.fail("Expected update")), from: bot, reply_to_message: undefined };
  api.add(
    update(20, {
      chat: group, from: bot, sender_chat: anonymous, is_topic_message: true, message_thread_id: 55,
      reply_to_message: topic, forward_origin: { type: "hidden_user", date: 1, sender_user_name: "朋友" },
      text: "😀资料 @PA_FAKE_BOT", entities: [
        { type: "text_link", offset: 2, length: 2, url: "https://example.test/notes" },
        { type: "mention", offset: 5, length: 12 },
      ],
    }),
    update(21, { chat: group, message_thread_id: 55, text: "/yes@pa_fake_bot",
      entities: [{ type: "bot_command", offset: 0, length: 16 }] }),
    update(22, { chat: group, text: "回复", reply_to_message: botReply }),
    update(23, { chat: group, text: "帮忙", entities: [{ type: "text_mention", offset: 0, length: 2, user: bot }] }),
    update(24, { chat: group, text: "普通消息" }),
    update(25, { text: undefined, location: { latitude: 30, longitude: 120 } }),
    update(26, { text: undefined, contact: { phone_number: "000", first_name: "朋友" } }),
    update(27, { text: undefined, dice: { emoji: "🎲", value: 5 } }),
    update(28, { text: undefined, rich_message: { blocks: [
      { type: "heading", size: 1, text: "标题" },
      { type: "paragraph", text: [{ type: "bold", text: "内容" }, "和", { type: "url", text: "链接", url: "https://example.test" }] },
    ] } }),
    update(29, { text: undefined }),
    update(30, { from: bot }),
    update(31, { from: { ...bot, id: 777 } }),
    { update_id: 32, edited_message: { ...(update(32).message ?? assert.fail("Expected update")), edit_date: 1 } },
  );
  const channel = adapter();
  const input = sink();
  await channel.start(input.consumer);
  await eventually(() => api.log("getUpdates").some(call => call.body.offset === 33));
  assert.equal(input.messages.length, 10);
  const [forwarded, command, reply, userMention, normal, location, contact, dice, rich, other] = input.messages;
  assert.equal(forwarded.id, "telegram:321:-900:20");
  assert.equal(forwarded.account, "321");
  assert.equal(forwarded.at, "2023-11-14T22:13:20.000Z");
  assert.equal(forwarded.channel, "telegram");
  assert.deepEqual(forwarded.sender, { id: "-4", name: "管理员" });
  assert.equal(forwarded.conversation, "-900:55");
  assert.equal(forwarded.replyTo, undefined);
  assert.equal(forwarded.mentionedBot, true);
  assert.match(forwarded.text, /^\[转发自 朋友\]\n😀\[资料\]\(https:\/\/example.test\/notes\)/);
  assert.equal(command.conversation, "-900");
  assert.equal(command.mentionedBot, true);
  assert.equal(reply.replyTo, "2");
  assert.equal(reply.mentionedBot, true);
  assert.equal(userMention.mentionedBot, true);
  assert.equal(normal.mentionedBot, false);
  assert.match(location.text, /位置.*30, 120/);
  assert.equal(location.mentionedBot, undefined);
  assert.match(contact.text, /联系人.*朋友/);
  assert.match(dice.text, /骰子.*5/);
  assert.match(rich.text, /标题\n\n内容和链接/);
  assert.equal(other.text, "[Telegram 消息]");
});

test("下载临时错误重试五次、永久大文件带说明，并继续投递后方消息", async t => {
  const { api, adapter, stateDir } = await fixture(t);
  api.files.set("stuck", "坏的内容");
  api.files.set("server-large", "服务端标记的大文件");
  api.hooks.set("download", (call, res) => {
    if (call.body.filePath === "files/server-large") {
      res.writeHead(200, { "content-length": 20 * 1024 ** 2 + 1 });
      res.flushHeaders();
      res.end();
      return;
    }
    res.writeHead(200, { "content-length": 25 });
    res.write("中断");
    res.destroy();
  });
  api.add(
    update(1, { text: undefined, caption: "附件说明", document: {
      file_id: "stuck", file_unique_id: "s", file_name: "临时.txt", mime_type: "text/plain",
    } }),
    update(2, { text: undefined, voice: { file_id: "large", file_unique_id: "l", duration: 1, file_size: 30 * 1024 ** 2 } }),
    update(3, { text: undefined, document: { file_id: "server-large", file_unique_id: "s-l", file_name: "大文件" } }),
    update(4, { text: "后方消息" }),
  );
  const channel = adapter();
  const input = sink();
  await channel.start(input.consumer);
  await eventually(() => input.messages.length === 4);
  assert.equal(api.log("download").length, 11);
  assert.deepEqual(api.log("getFile").map(call => call.body.file_id), [...Array(5).fill("stuck"), "server-large"]);
  assert.match(input.messages[0].text, /^附件说明\n.*临时.txt.*5 次/);
  assert.deepEqual(input.messages[0].attachments, []);
  assert.match(input.messages[1].text, /20 MB/);
  assert.match(input.messages[2].text, /20 MB/);
  assert.equal(input.messages[3].text, "后方消息");
  assert.deepEqual(await readdir(join(stateDir, "files", "321", "72", "1")), []);
  assert(input.states.some(state => state.status === "reconnecting"));
});

test("图片下载成功后，sink 重试沿用同一路径和已下载文件", async t => {
  const { api, adapter, stateDir } = await fixture(t);
  api.files.set("voice", "假声音");
  api.add(update(1, { text: undefined, voice: { file_id: "voice", file_unique_id: "v", duration: 2 } }));
  const channel = adapter();
  const input = sink();
  const paths: string[] = [];
  const consume = input.consumer.message;
  input.consumer.message = async message => {
    paths.push(message.attachments[0].path);
    if (paths.length === 1) throw new Error("稍后");
    await consume(message);
  };
  await channel.start(input.consumer);
  const received = await eventually(() => input.messages[0]);
  assert.deepEqual(paths, [paths[0], paths[0]]);
  assert(paths[0].startsWith(join(stateDir, "files")));
  assert.equal(api.log("download").length, 1);
  assert.equal(received.attachments[0].kind, "voice");
  assert.equal(received.attachments[0].mime, "audio/ogg");
});

test("代理在建立连接前持续失败也不跳过附件，恢复后补下载", async t => {
  const { api, adapter } = await fixture(t);
  const proxy = await fakeConnect(t, api.port);
  const input = sink();
  const channel = adapter({ proxy: `http://127.0.0.1:${proxy.port}` });
  api.files.set("lost-proxy", "代理恢复后的附件");
  let failureStart = 0;
  api.hooks.set("getFile", (call, res) => {
    if (!failureStart) {
      failureStart = proxy.records.length;
      proxy.controls.refuse = 100;
      res.setHeader("connection", "close");
    }
    return api.respond(call, res);
  });
  api.add(update(1, { text: undefined, document: { file_id: "lost-proxy", file_unique_id: "proxy" } }));
  await channel.start(input.consumer);
  await eventually(() => failureStart > 0 && proxy.records.length - failureStart >= 12);
  assert.equal(input.messages.length, 0);
  assert(api.log("getUpdates").every(call => call.body.offset === undefined));
  proxy.controls.refuse = 0;
  const message = await eventually(() => input.messages[0]);
  assert.equal(await readFile(message.attachments[0].path, "utf8"), "代理恢复后的附件");
});

test("附件响应断开且 getMe 探测也失败时一直保留附件，恢复后正常投递", async t => {
  const { api, adapter } = await fixture(t);
  let broken = false;
  let recovery = false;
  api.files.set("lost-api", "连接恢复后的附件");
  api.hooks.set("download", (call, res) => {
    if (recovery) return api.respond(call, res);
    broken = true;
    res.destroy();
  });
  api.hooks.set("getMe", (call, res) => {
    if (broken && !recovery) reject(res, 503, "the whole API is offline");
    else return api.respond(call, res);
  });
  api.add(update(1, { text: undefined, document: { file_id: "lost-api", file_unique_id: "api" } }));
  const input = sink();
  const channel = adapter();
  await channel.start(input.consumer);
  await eventually(() => api.log("getMe").length >= 8);
  assert.equal(input.messages.length, 0);
  assert(api.log("getUpdates").every(call => call.body.offset === undefined));
  recovery = true;
  const message = await eventually(() => input.messages[0]);
  assert.equal(await readFile(message.attachments[0].path, "utf8"), "连接恢复后的附件");
});

test("持久化按钮映射跨重启还原，陌生数据立即提示失效", async t => {
  const { api, adapter } = await fixture(t);
  const initial = adapter();
  const custom = "批准/审批:\0\n\ud800" + "复杂😀".repeat(30);
  const ops = [{ id: custom, label: "通过", style: "primary" as const },
    { id: "m:1", label: "拒绝", style: "danger" as const }, { id: "literal", label: "普通" }];
  assert((await initial.send(outgoing("buttons", "选择", { buttons: ops }))).ok);
  const buttons = api.log("sendMessage")[0].body.reply_markup.inline_keyboard[0];
  assert(buttons.every((button: { callback_data: string }) => Buffer.byteLength(button.callback_data) <= 64));
  assert.equal(new Set(buttons.map((button: { callback_data: string }) => button.callback_data)).size, 3);
  assert.deepEqual(buttons.map((button: { style?: string }) => button.style), ["primary", "danger", undefined]);
  await initial.stop();

  const topic = update(79, { chat: group, is_topic_message: true, message_thread_id: 50 }).message;
  assert.ok(topic != null);
  api.add(callback(90, buttons[0].callback_data, topic), callback(91, buttons[1].callback_data, topic),
    callback(92, buttons[2].callback_data), callback(93, "m:zzzz"));
  const after = adapter();
  const input = sink();
  await after.start(input.consumer);
  await eventually(() => api.log("getUpdates").some(call => call.body.offset === 94));
  assert.deepEqual(input.actions.map(action => action.buttonId), ops.map(button => button.id));
  const action = input.actions[0];
  assert.equal(action.id, "telegram:321:cb:callback-90");
  assert.equal(action.conversation, "-900:50");
  assert.equal(action.senderId, "72");
  assert.equal(action.messageId, "79");
  assert.equal(api.log("answerCallbackQuery").find(call => call.body.callback_query_id === "callback-93")?.body.text,
    "这个按钮已经失效了");
});

test("慢按钮回执和 typing 超过旧超时也能完成，轮询继续投递", async t => {
  const { api, adapter } = await fixture(t);
  const input = sink();
  const channel = adapter({ requestTimeoutMs: 4_000 });
  const answered = Promise.withResolvers<boolean>();
  api.hooks.set("answerCallbackQuery", async (_call, res) => {
    await sleep(2_150);
    answered.resolve(!res.destroyed);
    if (!res.destroyed) ok(res, true);
  });
  let typingDelivered = false;
  api.hooks.set("sendChatAction", async (_call, res) => {
    await sleep(1_120);
    typingDelivered = !res.destroyed;
    if (typingDelivered) ok(res, true);
  });
  api.add(callback(1, "p:accept"), update(2, { text: "按钮答复等待时收到的消息" }));
  await channel.start(input.consumer);
  const typing = channel.typing("72");
  await eventually(() => input.messages.length === 1 && input.actions.length === 1);
  assert.equal(input.messages[0].text, "按钮答复等待时收到的消息");
  assert.equal(typingDelivered, false);
  await typing;
  assert(typingDelivered);
  assert(await answered.promise);
  assert.equal(api.log("answerCallbackQuery").length, 1);
  assert.equal(api.log("sendChatAction").length, 1);
});

test("启动不等网络，长轮询超时自动重连，stop 会中止请求，之后可再次 start", async t => {
  const { api, adapter } = await fixture(t);
  let closed = 0;
  let stall = true;
  api.hooks.set("getUpdates", async (call, res) => {
    if (stall) { await untilClosed(res); closed++; }
    else await api.respond(call, res);
  });
  const input = sink();
  const channel = adapter({ requestTimeoutMs: 90, pollTimeoutSeconds: 15 });
  const beforeStart = Date.now();
  await channel.start(input.consumer);
  assert(Date.now() - beforeStart < 85);
  await eventually(() => closed === 1 && input.states.some(state => state.status === "reconnecting"));
  stall = false;
  await eventually(() => input.states.at(-1)?.status === "connected");
  assert.equal(api.log("getUpdates").at(-1)?.body.timeout, 0);
  await eventually(() => api.log("getUpdates").some(call => call.body.timeout === 15));
  const beforeStop = Date.now();
  await Promise.all([channel.stop(), channel.stop()]);
  assert(Date.now() - beforeStop < 1_000);
  const requests = api.calls.length;
  await sleep(40);
  assert.equal(api.calls.length, requests);
  api.add(update(28));
  await channel.start(input.consumer);
  await eventually(() => input.messages.length);
  assert.equal(input.messages[0].id, "telegram:321:72:28");
});

test("stop 等在途 sink 完成后持久化；永不返回的 sink 也有截止时间", async t => {
  const { api, adapter } = await fixture(t);
  api.add(update(8), update(9));
  const input = sink();
  const gate = Promise.withResolvers<void>();
  input.consumer.message = async message => {
    input.messages.push(message);
    await gate.promise;
  };
  const first = adapter();
  await first.start(input.consumer);
  await eventually(() => input.messages.length === 1);
  const stopping = first.stop();
  gate.resolve();
  await stopping;
  assert.equal(input.messages.length, 1);

  const hanging = adapter();
  const next = sink();
  next.consumer.message = async message => {
    next.messages.push(message);
    await new Promise(() => {});
  };
  await hanging.start(next.consumer);
  await eventually(() => next.messages.length === 1);
  assert.equal(next.messages[0].id, "telegram:321:72:9");
  const before = Date.now();
  await hanging.stop();
  assert(Date.now() - before < 2_100);
});

test("409 分辨 webhook 与并发轮询、429 按时间等待，并合并重复状态", async t => {
  const { api, adapter } = await fixture(t);
  let calls = 0;
  api.hooks.set("getUpdates", (call, res) => {
    calls++;
    if (calls === 1) reject(res, 409, "Conflict: can't use getUpdates method while webhook is active");
    else if (calls <= 3) reject(res, 409, "Conflict: terminated by other getUpdates request");
    else if (calls === 4) reject(res, 429, "Too Many Requests", 0.075);
    else return api.respond(call, res);
  });
  const input = sink();
  const channel = adapter();
  await channel.start(input.consumer);
  await eventually(() => input.states.at(-1)?.status === "connected");
  assert.equal(api.log("deleteWebhook").length, 2);
  assert.equal(input.states.filter(state => state.detail?.includes("另一个轮询")).length, 1);
  assert(input.states.some(state => state.detail?.includes("webhook")));
  assert(input.states.some(state => state.detail?.includes("收取频率")));
  assert(api.log("getUpdates")[4].at - api.log("getUpdates")[3].at >= 65);
  assert.equal(api.log("getUpdates")[4].body.timeout, 0);
});

test("无效 token、401、404 进入 needs-login，保密诊断不再轮询", async t => {
  const { api, adapter, config } = await fixture(t);
  const malformed = adapter({ token: "bad-token" });
  const invalid = sink();
  await malformed.start(invalid.consumer);
  assert.equal(invalid.states[0].status, "needs-login");
  assert.equal(api.calls.length, 0);
  for (const code of [401, 404]) {
    api.hooks.set("getMe", (_call, res) => reject(res, code, `https://hidden.test/bot${config.token}/`));
    const input = sink();
    const channel = adapter();
    await channel.start(input.consumer);
    await eventually(() => input.states.length);
    const state = input.states[0];
    assert.equal(state.status, "needs-login");
    assert.match((state.detail ?? assert.fail("Expected state.detail")), /BotFather.*config.json.*重启/);
    assert(!(state.detail ?? assert.fail("Expected state.detail")).includes(config.token));
    await channel.stop();
  }
  assert.equal(api.log("getMe").length, 2);
  assert.equal(api.log("getUpdates").length, 0);
});

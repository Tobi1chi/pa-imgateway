import assert from "node:assert/strict";
import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { renderMarkdown, splitClassic } from "../src/core/markdown.ts";
import { Store } from "../src/core/store.ts";
import { eventually, fixture, outgoing, reject, sink, untilClosed } from "./fake.ts";

test("经典 Markdown 保留字面文字、格式和 UTF-16 偏移，并对齐中日韩字符", () => {
  const source = [
    "# 标题",
    "",
    "😀 **粗体** *斜体* ~~删除~~ `a_b` $5 <tag> my_file.txt **未闭合",
    "",
    "- [x] 完成",
    "  - 子项",
    "- [ ] 未完成",
    "",
    "3. 有序",
    "",
    "> 引用",
    "",
    "[官网](https://example.test) ![图片](https://example.test/i.png) [文件](file:///tmp/a)",
    "",
    "| 词 | 值 |",
    "| :- | -: |",
    "| 汉 | 7 |",
    "| a | 22 |",
    "",
    "```ts",
    "const x = 1",
    "```",
    "",
    "---",
  ].join("\n");
  const { classic, rich } = renderMarkdown(source);
  assert.match(classic.text, /😀 粗体 斜体 删除 a_b \$5 <tag> my_file\.txt \*\*未闭合/);
  assert.match(classic.text, /☑ 完成\n {2}• 子项\n☐ 未完成/);
  assert.match(classic.text, /3\. 有序/);
  assert.match(classic.text, /词 │ 值\n.*\n汉 │ {2}7\na {2}│ 22/);
  assert.match(classic.text, /文件 \(file:\/\/\/tmp\/a\)/);
  const entities = classic.entities.map(entity => ({ ...entity,
    content: classic.text.slice(entity.offset, entity.offset + entity.length),
  }));
  assert(entities.some(entity => entity.type === "bold" && entity.content === "粗体" &&
    entity.offset === classic.text.indexOf("😀") + 3));
  assert.deepEqual(entities.filter(entity => entity.type === "text_link").map(entity => entity.content), ["官网", "图片"]);
  assert(entities.some(entity => entity.type === "pre" && entity.language === "ts" && entity.content === "const x = 1"));
  assert(entities.some(entity => entity.type === "blockquote" && entity.content === "引用"));
  assert.deepEqual(rich?.blocks.map(block => block.type),
    ["heading", "paragraph", "list", "list", "blockquote", "paragraph", "table", "pre", "divider"]);
  assert(rich?.interesting);
  const recovered = renderMarkdown("| a | b |\n| - | - |\n| c | d | 没有被截断 |");
  assert.match(recovered.classic.text, /没有被截断/);
  assert.match(renderMarkdown("```ts\nconst x = 2").classic.text, /```ts\nconst x = 2/);
});

test("经典拆分保持 UTF-16 上限、emoji、代码实体和追加内容时的前缀", () => {
  const family = "👨‍👩‍👧‍👦";
  const head = ("汉字😀 " + family + "\n").repeat(400);
  const body = `${head}\n\n${"x".repeat(4092)}${family}${"y".repeat(2500)}`;
  const first = splitClassic({ text: body, entities: [{ type: "pre", offset: 0, length: body.length, language: "ts" }] });
  const second = splitClassic({ text: body + "✨".repeat(3000), entities: [] });
  assert.deepEqual(first.slice(0, -1).map(chunk => chunk.text), second.slice(0, first.length - 1).map(chunk => chunk.text));
  assert.equal(first.map(chunk => chunk.text).join(""), body);
  for (const chunk of first) {
    assert(chunk.text.length <= 4096);
    assert.doesNotMatch(chunk.text, /^[\udc00-\udfff]|[\ud800-\udbff]$/);
    assert.deepEqual(chunk.entities, [{ type: "pre", offset: 0, length: chunk.text.length, language: "ts" }]);
  }
  const exact = splitClassic({ text: `${"z".repeat(4095)}${family}后续`, entities: [] });
  assert.equal(exact[0].text.length, 4095);
  assert(exact[1].text.startsWith(family));
});

test("富消息保留原生块并按模式选择，超出各项限制时走经典", async t => {
  const { api, adapter } = await fixture(t);
  const channel = adapter();
  assert((await channel.send(outgoing("simple", "普通 **文字**"))).ok);
  assert((await channel.send(outgoing("heading", "# 标题\n\n- [x] 完成\n\n|a|b|\n|-|-|\n|1|2|"))).ok);
  const long = "字".repeat(5_000);
  const result = await channel.send(outgoing("long-classic", long));
  assert(result.ok && result.messageIds.length === 2);
  const chunks = api.log("sendMessage").slice(1).map(call => call.body.text);
  assert.deepEqual(chunks.map(text => text.length), [4_096, 904]);
  assert.equal(chunks.join(""), long);
  const rich = api.log("sendRichMessage");
  assert.deepEqual(rich[0].body.rich_message.blocks.map((block: { type: string }) => block.type), ["heading", "list", "table"]);
  assert.equal(rich[0].body.rich_message.markdown, undefined);
  assert.equal(rich[0].body.parse_mode, undefined);
  assert.equal(rich.length, 1);
  const always = adapter({ richMessages: "always" });
  const alwaysResult = await always.send(outgoing("always", long));
  assert(alwaysResult.ok && alwaysResult.messageIds.length === 1);
  const off = adapter({ richMessages: "off" });
  assert((await off.send(outgoing("off", "# 普通标题"))).ok);
  assert.equal(api.log("sendRichMessage").length, 2);
  assert.equal(api.log("sendMessage").length, 4);
  assert.equal(renderMarkdown("x".repeat(32_769)).rich, undefined);
  assert.equal(renderMarkdown(Array(501).fill("段落").join("\n\n")).rich, undefined);
  assert.equal(renderMarkdown([Array(21).fill("名").join("|"), Array(21).fill("-").join("|")].join("\n")).rich, undefined);
  assert.equal(renderMarkdown(">".repeat(17) + " 深层引用").rich, undefined);
  assert.equal(renderMarkdown("x".repeat(32_768)).rich?.blocks.length, 1);
});

test("富消息 400 降级、经典格式拒绝后发纯文本，404 后停用富消息", async t => {
  const { api, adapter } = await fixture(t);
  const channel = adapter();
  api.hooks.set("sendRichMessage", (_call, res) => reject(res, 400, "Bad Request: unsupported rich blocks"));
  api.hooks.set("sendMessage", (call, res) => {
    if (call.body.entities) reject(res, 400, "Bad Request: can't parse entities");
    else return api.respond(call, res);
  });
  assert((await channel.send(outgoing("fallback", "# 标题\n\n普通 **字** <tag>"))).ok);
  assert.deepEqual(api.calls.map(call => call.method), ["sendRichMessage", "sendMessage", "sendMessage"]);
  assert.equal(api.calls[2].body.text, "标题\n\n普通 字 <tag>");
  assert.equal(api.calls[2].body.entities, undefined);
  api.hooks.set("sendRichMessage", (_call, res) => {
    res.writeHead(404);
    res.end("not found");
  });
  api.hooks.delete("sendMessage");
  assert((await channel.send(outgoing("missing-rich", "# 旧服务器"))).ok);
  assert((await channel.send(outgoing("cached-missing-rich", "# 再发一条"))).ok);
  assert((await adapter().send(outgoing("cached-on-new-adapter", "# 新实例也直接降级"))).ok);
  assert.equal(api.log("sendRichMessage").length, 2);
  assert.deepEqual(api.log("sendMessage").slice(-3).map(call => call.body.text), ["旧服务器", "再发一条", "新实例也直接降级"]);
});

test("检查所有附件后才发，支持带 caption 媒体、话题、reply 和照片降级", async t => {
  const { api, adapter, directory } = await fixture(t);
  const local = join(directory, "payload.bin");
  const huge = join(directory, "huge.bin");
  await writeFile(local, "内容");
  await writeFile(huge, "");
  await truncate(huge, 50 * 1024 ** 2 + 1);
  const image = { kind: "image" as const, mime: "image/png", name: "../原图.png", path: local };
  const channel = adapter();
  for (const file of [join(directory, "absent.bin"), huge]) {
    const result = await channel.send(outgoing(file, "不能先发", { attachments: [image, { ...image, path: file }] }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "unsupported");
  }
  assert.equal(api.calls.length, 0);
  api.hooks.set("sendPhoto", (_call, res) => reject(res, 400, "Bad Request: PHOTO_INVALID_DIMENSIONS"));
  const sent = await channel.send(outgoing("photo", "**说明**", {
    conversation: "-900:7", replyTo: "88", attachments: [image], buttons: [{ id: "p", label: "查看" }],
  }));
  assert(sent.ok);
  assert.deepEqual(api.calls.map(call => call.method), ["sendPhoto", "sendDocument"]);
  for (const call of api.calls) {
    assert.match((call.multipart ?? assert.fail("Expected call.multipart")), /filename="原图\.png"/);
    assert.match((call.multipart ?? assert.fail("Expected call.multipart")), /内容/);
    assert.deepEqual(call.body.reply_parameters, { message_id: 88, allow_sending_without_reply: true });
    assert.equal(call.body.chat_id, -900);
    assert.equal(call.body.message_thread_id, 7);
    assert.equal(call.body.caption, "说明");
    assert.deepEqual(call.body.caption_entities, [{ type: "bold", offset: 0, length: 2 }]);
    assert.equal(call.body.reply_markup.inline_keyboard[0][0].text, "查看");
  }
  assert((await channel.send(outgoing("voice", "", { attachments: [{ ...image, name: "说话.ogg", kind: "voice", mime: "audio/ogg" }] }))).ok);
  assert((await channel.send(outgoing("audio-file", "", { attachments: [{ ...image, name: "说话.wav", kind: "voice", mime: "audio/wav" }] }))).ok);
  assert.deepEqual(api.calls.slice(-2).map(call => call.method), ["sendVoice", "sendDocument"]);
  await channel.typing("-900:7");
  assert.deepEqual(api.log("sendChatAction")[0].body, { chat_id: -900, message_thread_id: 7, action: "typing" });
});

test("超过照片上限但未超过上传上限的图片直接发文件", async t => {
  const { api, adapter, directory } = await fixture(t);
  const file = join(directory, "large.png");
  await writeFile(file, "");
  await truncate(file, 10 * 1024 ** 2 + 1);
  const sent = await adapter().send(outgoing("large-photo", "", {
    attachments: [{ kind: "image", path: file, mime: "image/png" }],
  }));
  assert(sent.ok);
  assert.deepEqual(api.calls.map(call => call.method), ["sendDocument"]);
  assert(api.calls[0].multipart?.includes('filename="large.png"'));
});

test("长文字和多个附件顺序发送，按钮只挂最后一条文字，无文字挂末尾附件", async t => {
  const { api, adapter, directory } = await fixture(t);
  const local = join(directory, "report.txt");
  await writeFile(local, "文件");
  const file = { kind: "file" as const, mime: "text/plain", path: local };
  const channel = adapter({ richMessages: "off" });
  const notify = [{ id: "a", label: "这一个按钮标签比较长要放在单独一行" }, { id: "b", label: "短" }];
  const result = await channel.send(outgoing("long-with-files", "内容 ".repeat(1900), {
    conversation: "-900:8", replyTo: "90", attachments: [file, file], buttons: notify,
  }));
  assert(result.ok);
  assert.deepEqual(api.calls.map(call => call.method), ["sendMessage", "sendMessage", "sendDocument", "sendDocument"]);
  assert(api.calls.every(call => call.body.message_thread_id === 8));
  assert.equal(api.calls[0].body.reply_parameters.message_id, 90);
  assert(api.calls.slice(1).every(call => call.body.reply_parameters === undefined));
  assert.equal(api.calls[1].body.reply_markup.inline_keyboard.length, 2);
  assert(api.calls.filter((_call, index) => index !== 1).every(call => call.body.reply_markup === undefined));
  const noText = await channel.send(outgoing("files-only", "", { attachments: [file, file], buttons: notify }));
  assert(noText.ok);
  assert.equal(api.calls.at(-2)?.body.reply_markup, undefined);
  assert.equal(api.calls.at(-1)?.body.reply_markup.inline_keyboard[0][0].text, notify[0].label);
});

test("发送按会话串行；账本成功后跨重启重放，部分成功只补发未完成的片", async t => {
  const { api, adapter } = await fixture(t);
  const channel = adapter({ richMessages: "off", maxRateLimitWaitSeconds: 0 });
  const gate = Promise.withResolvers<void>();
  let attempts = 0;
  api.hooks.set("sendMessage", async (call, res) => {
    if (++attempts === 1) await gate.promise;
    if (attempts === 2) reject(res, 429, "Too Many Requests", 0.07);
    else await api.respond(call, res);
  });
  const original = outgoing("resume", "A".repeat(5_000));
  const first = channel.send(original);
  await eventually(() => api.calls.length);
  const queued = channel.send(outgoing("after", "这个随后才发"));
  await sleep(20);
  assert.equal(api.calls.length, 1);
  gate.resolve();
  const result = await first;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "rate-limited");
  const other = await queued;
  assert.equal(other.ok, false);
  if (!other.ok) assert.equal(other.reason, "rate-limited");
  assert.equal(api.log("sendMessage").length, 2);
  await sleep(80);
  assert((await channel.send(outgoing("after", "这个随后才发"))).ok);
  const completed = await channel.send(original);
  assert.deepEqual(completed, { ok: true, messageIds: ["101", "103"] });
  assert.deepEqual(api.log("sendMessage").map(call => call.body.text.length), [4096, 904, 6, 904]);
  await channel.stop();

  const again = adapter();
  assert.deepEqual(await again.send(outgoing("resume", "同 key 的新文案")), completed);
  assert.equal(api.log("sendMessage").length, 4);
});

test("429 有界等待、typing 在冷却期跳过，普通拒绝返回对应原因", async t => {
  const { api, adapter, config } = await fixture(t);
  const channel = adapter({ maxRateLimitWaitSeconds: 1 });
  const input = sink();
  await channel.start(input.consumer);
  await eventually(() => input.states.at(-1)?.status === "connected");
  api.hooks.set("sendMessage", (call, res) => {
    if (call.body.text === "慢一下" && api.log("sendMessage").length === 1) reject(res, 429, "Too Many Requests", 0.08);
    else if (call.body.text === "冷却") reject(res, 429, "Too Many Requests", 2);
    else if (call.body.text === "拉黑") reject(res, 403, "Bot blocked");
    else if (call.body.text === "废弃") reject(res, 401, `credential ${config.token}`);
    else return api.respond(call, res);
  });
  assert((await channel.send(outgoing("retry-429", "慢一下"))).ok);
  const [first, second] = api.log("sendMessage");
  assert(second.at - first.at >= 70);
  const cooled = await channel.send(outgoing("cool", "冷却"));
  assert(!cooled.ok && cooled.reason === "rate-limited" && cooled.retryAfterMs === 2_000);
  await channel.typing("72");
  assert.equal(api.log("sendChatAction").length, 0);
  const denied = await channel.send(outgoing("blocked", "拉黑", { conversation: "73" }));
  assert(!denied.ok && denied.reason === "window-closed" && denied.detail.includes("解除拉黑"));
  const unauthorized = await channel.send(outgoing("invalid-auth", "废弃", { conversation: "74" }));
  assert(!unauthorized.ok && unauthorized.reason === "auth" && !unauthorized.detail.includes(config.token));
  assert.equal(input.states.at(-1)?.status, "needs-login");
  const calls = api.log("sendMessage").length;
  assert((await channel.send(outgoing("retry-429", "重复调用"))).ok);
  assert.equal(api.log("sendMessage").length, calls);
  assert.equal((await channel.send(outgoing("bad-convo", "x", { conversation: "@invalid" }))).ok, false);
});

test("已发送后的断连、5xx、乱码和崩溃 in-flight 都保持 unknown，不盲重发", async t => {
  const { api, adapter, stateDir } = await fixture(t);
  const channel = adapter();
  api.hooks.set("sendMessage", (call, res) => {
    if (call.body.text === "断连") res.destroy();
    else if (call.body.text === "5xx") reject(res, 503, "Temporary upstream");
    else { res.writeHead(200); res.end("not json"); }
  });
  for (const text of ["断连", "5xx", "坏响应"]) {
    const result = await channel.send(outgoing(text, text));
    assert(!result.ok && result.reason === "unknown");
    assert.deepEqual(await channel.send(outgoing(text, "请勿重发")), result);
  }
  assert.equal(api.log("sendMessage").length, 3);
  await channel.stop();

  const store = new Store(stateDir);
  store.createLedger("321", "72", "crashed", [{ kind: "text", body: { text: "未确认", entities: [] } }]);
  assert(store.claim("321", "72", "crashed", 0));
  store.close();
  const restarted = adapter();
  const result = await restarted.send(outgoing("crashed", "未确认"));
  assert(!result.ok && result.reason === "unknown");
  assert.equal(api.log("sendMessage").length, 3);
});

test("发送超时不会自动重发，部分确定拒绝含已发出数量", async t => {
  const { api, adapter } = await fixture(t);
  const channel = adapter({ requestTimeoutMs: 75, richMessages: "off" });
  api.hooks.set("sendMessage", async (call, res) => {
    if (call.body.text === "卡住") await untilClosed(res);
    else if (call.body.text.length < 1000) reject(res, 400, "Bad Request: chat not found");
    else await api.respond(call, res);
  });
  const stalled = await channel.send(outgoing("timeout", "卡住"));
  assert(!stalled.ok && stalled.reason === "unknown");
  assert.equal(api.log("sendMessage").length, 1);
  const partial = await channel.send(outgoing("partial-unsupported", "a".repeat(5_000)));
  assert(!partial.ok && partial.reason === "unsupported");
  assert.match(partial.detail, /已发出 1\/2 条/);
});

test("账本一片也没发出时，同 key 重试用本次的文字、附件和按钮重新规划", async t => {
  const { api, adapter, directory } = await fixture(t);
  const file = join(directory, "new.txt");
  await writeFile(file, "新附件");
  api.hooks.set("sendMessage", (_call, res) => reject(res, 400, "Bad Request: message rejected"));
  const initial = adapter({ richMessages: "off" });
  const rejected = await initial.send(outgoing("replace-pending", "a".repeat(5_000)));
  assert(!rejected.ok && rejected.reason === "unsupported");
  assert.equal(api.log("sendMessage").length, 1);
  await initial.stop();

  const resuming = adapter({ richMessages: "off" });
  const result = await resuming.send(outgoing("replace-pending", "**新说明**", {
    attachments: [{ kind: "file", mime: "text/plain", path: file }],
    buttons: [{ id: "new", label: "确认" }],
  }));
  assert.deepEqual(result, { ok: true, messageIds: ["101"] });
  assert.equal(api.log("sendMessage").length, 1);
  const [sent] = api.log("sendDocument");
  assert.equal(sent.body.caption, "新说明");
  assert.equal(sent.body.reply_markup.inline_keyboard[0][0].callback_data, "p:new");
  assert.match((sent.multipart ?? assert.fail("Expected sent.multipart")), /新附件/);
});

test("编辑复用发送拆分组，扩展、缩短、重启后编辑，清理多余后续消息与按钮", async t => {
  const { api, adapter } = await fixture(t);
  const channel = adapter({ richMessages: "off" });
  const key = "editable";
  const initial = await channel.send(outgoing(key, "a".repeat(5_000), { buttons: [{ id: "old", label: "旧" }] }));
  assert(initial.ok);
  const [root, continuation] = initial.messageIds;
  const long = await channel.edit("72", root, outgoing(key, "b".repeat(10_000), { buttons: [{ id: "new", label: "新" }] }));
  assert(long.ok);
  assert.deepEqual(long.messageIds.slice(0, 2), [root, continuation]);
  assert.equal(long.messageIds.length, 3);
  assert.deepEqual(api.log("editMessageText").map(call => String(call.body.message_id)), [root, continuation]);
  assert.equal(api.log("sendMessage").at(-1)?.body.reply_markup.inline_keyboard[0][0].callback_data, "p:new");
  await channel.stop();

  const restarted = adapter({ richMessages: "off" });
  const shortened = await restarted.edit("72", root, outgoing(key, "短了"));
  assert.deepEqual(shortened, { ok: true, messageIds: [root] });
  assert.deepEqual(api.log("deleteMessage").map(call => String(call.body.message_id)), long.messageIds.slice(1).reverse());
  assert.deepEqual(api.log("editMessageText").at(-1)?.body.reply_markup, { inline_keyboard: [] });
  assert.deepEqual(await restarted.send(outgoing(key, "不会再次发送")), initial);
});

test("从媒体 caption 扩展后续消息再清理，原始媒体仍保留", async t => {
  const { api, adapter, directory } = await fixture(t);
  const file = join(directory, "sample.txt");
  await writeFile(file, "正文附件");
  const channel = adapter();
  const initial = await channel.send(outgoing("caption", "说明", {
    conversation: "-900:7", attachments: [{ kind: "file", mime: "text/plain", path: file }],
  }));
  assert(initial.ok);
  const [root] = initial.messageIds;
  const edited = await channel.edit("-900:7", root, outgoing("caption", "s".repeat(1110), {
    buttons: [{ id: "edit", label: "更新" }],
    attachments: [{ kind: "file", mime: "text/plain", path: "/not-present" }],
  }));
  assert(edited.ok);
  assert.equal(edited.messageIds.length, 2);
  const caption = api.log("editMessageCaption")[0];
  assert.equal(caption.body.caption.length, 1024);
  assert.equal(caption.body.message_thread_id, 7);
  assert.equal(api.log("sendMessage")[0].body.text.length, 86);
  assert.equal(api.log("sendMessage")[0].body.reply_markup.inline_keyboard[0][0].text, "更新");
  assert.deepEqual(await channel.edit("-900:7", root, outgoing("caption", "")), initial);
  assert.equal(api.log("editMessageCaption")[1].body.caption, "");
  assert.equal(String(api.log("deleteMessage")[0].body.message_id), edited.messageIds[1]);
});

test("陌生媒体用 caption 编辑，保存类型并把超长内容续发", async t => {
  const { api, adapter } = await fixture(t);
  api.hooks.set("editMessageText", (_call, res) =>
    reject(res, 400, "Bad Request: there is no text in the message to edit"));
  const channel = adapter();
  const first = await channel.edit("-900:8", "321", outgoing("foreign-caption", "# 审批结果", {
    buttons: [{ id: "details", label: "详情" }],
  }));
  assert.deepEqual(first, { ok: true, messageIds: ["321"] });
  assert(api.log("editMessageText")[0].body.rich_message);
  const [caption] = api.log("editMessageCaption");
  assert.equal(caption.body.caption, "审批结果");
  assert.equal(caption.body.caption_entities[0].type, "bold");
  assert.equal(caption.body.message_thread_id, 8);
  assert(caption.body.reply_markup.inline_keyboard.length);
  await channel.stop();

  const restarted = adapter();
  const longer = await restarted.edit("-900:8", "321", outgoing("foreign-caption", "字".repeat(1_200)));
  assert.deepEqual(longer, { ok: true, messageIds: ["321", "101"] });
  assert.equal(api.log("editMessageText").length, 1);
  const [, updated] = api.log("editMessageCaption");
  assert.equal(updated.body.caption.length, 1_024);
  assert.deepEqual(updated.body.reply_markup, { inline_keyboard: [] });
  assert.equal(api.log("sendMessage")[0].body.text.length, 176);
});

test("沿用富消息编辑、格式降级和 no-op 成功", async t => {
  const { api, adapter } = await fixture(t);
  const channel = adapter();
  const rich = await channel.send(outgoing("rich-edit", "# 富消息"));
  assert(rich.ok);
  const [id] = rich.messageIds;
  assert((await channel.edit("72", id, outgoing("rich-edit", "短一点"))).ok);
  assert.equal(api.log("editMessageText")[0].body.rich_message.blocks[0].text, "短一点");
  api.hooks.set("editMessageText", (call, res) => {
    if (call.body.rich_message) reject(res, 400, "Bad Request: rich formatting unavailable");
    else if (call.body.entities) reject(res, 400, "Bad Request: can't parse entities");
    else reject(res, 400, "Bad Request: message is not modified");
  });
  assert.deepEqual(await channel.edit("72", id, outgoing("rich-edit", "**一样**")), rich);
  assert.deepEqual(api.log("editMessageText").slice(-3).map(call =>
    [Boolean(call.body.rich_message), Boolean(call.body.entities)]), [[true, false], [false, true], [false, false]]);
});

test("编辑节流保留最新内容，群聊使用三倍间隔，所有合并调用落地后返回", async t => {
  const { api, adapter } = await fixture(t);
  const channel = adapter({ editIntervalMs: 60, richMessages: "off" });
  assert((await channel.edit("-900", "13", outgoing("stream", "第一段"))).ok);
  let secondResolved = false;
  const second = channel.edit("-900", "13", outgoing("stream", "会被合并")).then(result => {
    secondResolved = true;
    return result;
  });
  const third = channel.edit("-900", "13", outgoing("stream", "最后一段"));
  await sleep(40);
  assert.equal(secondResolved, false);
  const [a, b] = await Promise.all([second, third]);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { ok: true, messageIds: ["13"] });
  const calls = api.log("editMessageText");
  assert.deepEqual(calls.map(call => call.body.text), ["第一段", "最后一段"]);
  assert(calls[1].at - calls[0].at >= 160);
});

test("空消息和错误会话均返回 unsupported；typing 和未知编辑失败不抛异常", async t => {
  const { api, adapter } = await fixture(t);
  const channel = adapter();
  const attempts = [
    await channel.send(outgoing("empty", "  ")),
    await channel.send(outgoing("invalid", "a", { conversation: "-900:x" })),
    await channel.edit("72", "x", outgoing("bad", "a")),
  ];
  assert(attempts.every(result => !result.ok && result.reason === "unsupported"));
  assert.equal(api.calls.length, 0);
  api.hooks.set("sendChatAction", (_call, res) => { res.destroy(); });
  await channel.typing("72");
  assert.equal(api.log("sendChatAction").length, 2);
  api.hooks.set("sendChatAction", (_call, res) => reject(res, 429, "Too Many Requests", 2));
  await channel.typing("72");
  await channel.typing("72");
  assert.equal(api.log("sendChatAction").length, 3);
  api.hooks.set("editMessageText", (_call, res) => reject(res, 400, "Bad Request: message to edit not found"));
  const missing = await channel.edit("73", "3", outgoing("edit-missing", "a"));
  assert(!missing.ok && missing.reason === "unsupported");
});

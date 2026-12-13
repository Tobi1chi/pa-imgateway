import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { encode } from "silk-wasm";
import { createWeixinAdapter } from "../src/index.ts";
import { filterMarkdown, splitMarkdown } from "../src/markdown.ts";
import { createSink, fakeBackend, fixtureDir, sampleMessage, until } from "./fake-backend.ts";

function encrypt(data: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XK24AAAAASUVORK5CYII=", "base64");

test("图片、视频、文件和 SILK 下载解密，校验格式、文件名和转写", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  const expired = join(dataDir, "pa-imgateway", "weixin", "media", "2000-01-01");
  mkdirSync(expired, { recursive: true });
  writeFileSync(join(expired, "old.txt"), "old");
  const key = Buffer.alloc(16, 5);
  const hex = Buffer.from(key.toString("hex")).toString("base64");
  const video = Buffer.from("0000ftypmp42");
  const file = Buffer.from("测试文件");
  const silk = Buffer.from((await encode(Buffer.alloc(4_800), 24_000)).data);
  const pages = new Map<string, Buffer>([
    ["picture", encrypt(png, key)], ["plain", png], ["file", encrypt(file, key)],
    ["video", encrypt(video, key)], ["voice", encrypt(silk, key)],
  ]);
  backend.on("cdn/download", (call, res) => {
    const data = pages.get(call.url.searchParams.get("encrypted_query_param") ?? "");
    if (!data) { res.writeHead(404).end(); return; }
    res.end(data);
  });
  const media = (name: string, aes_key = hex) => ({ encrypt_query_param: name, aes_key });
  const voice = (name: string, text: string) => ({ type: 3, voice_item: { media: media(name), text } });
  let updates = 0;
  backend.on("getupdates", () => updates++ ? { ret: 0 } : { msgs: [
    sampleMessage("1", "", { item_list: [
      { type: 2, image_item: { aeskey: key.toString("hex"), file_name: "../图.jpg", media: media("picture", "invalid") } },
      { type: 2, image_item: { file_name: "../图.jpg", media: { encrypt_query_param: "plain" } } },
      { type: 4, file_item: { file_name: "..\\文件.txt", md5: createHash("md5").update(file).digest("hex"), media: media("file") } },
      { type: 5, video_item: { media: media("video", key.toString("base64")) } },
      voice("voice", "语音转写"),
    ] }),
    sampleMessage("2", "", { item_list: [voice("missing", "仅转写")] }),
    sampleMessage("3", "", { item_list: [voice("voice", "纯语音转写")] }),
    sampleMessage("4", "", { item_list: [
      { type: 1, text_item: { text: "普通文字" } },
      voice("voice", "保存在附件"),
      voice("missing", "第二段下载失败的转写"),
    ] }),
  ] });
  const adapter = createWeixinAdapter({ dataDir, config: backend.config });
  t.after(() => adapter.stop());
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.messages.length === 4);
  const [first, second, voiceOnly, mixed] = events.messages;
  assert.ok(!existsSync(expired));
  assert.equal(first.text, "");
  assert.equal(second.text, "仅转写");
  assert.deepEqual(second.attachments, []);
  const [image, sameImage, document, clip, audio] = first.attachments;
  assert.deepEqual(first.attachments.map((item) => item.mime), ["image/png", "image/png", "text/plain", "video/mp4", "audio/wav"]);
  assert.deepEqual(readFileSync(image.path), png);
  assert.notEqual(image.path, sameImage.path);
  assert.equal(document.name, "文件.txt");
  assert.deepEqual(readFileSync(document.path), file);
  assert.equal(clip.kind, "file");
  assert.equal(audio.transcript, "语音转写");
  assert.equal(readFileSync(audio.path).toString("ascii", 0, 4), "RIFF");
  assert.equal(voiceOnly.text, "");
  assert.deepEqual(voiceOnly.attachments.map(({ kind, transcript }) => [kind, transcript]), [["voice", "纯语音转写"]]);
  assert.equal(mixed.text, "普通文字\n第二段下载失败的转写");
  assert.deepEqual(mixed.attachments.map(({ transcript }) => transcript), ["保存在附件"]);
  assert.equal(backend.seen("cdn/download").length, 9);
  assert.ok(backend.seen("cdn/download").every((call) => !call.headers.authorization));
});

test("媒体下载失败不阻塞，网络错最多三次，4xx 和解密失败不重试", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  const counts = new Map<string, number>();
  backend.on("cdn/download", (call, res) => {
    const kind = call.url.searchParams.get("encrypted_query_param")!;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (kind === "slow") res.writeHead(500).end();
    else if (kind === "missing") res.writeHead(404).end();
    else res.end(Buffer.alloc(7));
  });
  let provided = false;
  backend.on("getupdates", () => provided ? { ret: 0 } : (provided = true, { msgs: [
    sampleMessage("1", "", { item_list: ["slow", "missing", "bad-key"].map((kind) => ({
      type: 2, image_item: { media: { encrypt_query_param: kind,
        ...(kind === "bad-key" ? { aes_key: Buffer.alloc(16).toString("base64") } : {}) } },
    })) }),
    sampleMessage("2", "照常收到"),
  ] }));
  const adapter = createWeixinAdapter({ dataDir, config: backend.config });
  t.after(() => adapter.stop());
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.messages.length === 2);
  assert.deepEqual([...counts.values()], [3, 1, 1]);
  assert.match(events.messages[0].text, /图片没能下载.*404/);
  assert.match(events.messages[0].text, /改个名字再发一次/);
  assert.equal(events.messages[1].text, "照常收到");
});

test("发送前加密上传，校验回执头并降级非支持图片为普通文件", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  let supplied = false;
  backend.on("getupdates", () => supplied ? { ret: 0 } : (supplied = true, { msgs: [sampleMessage("1", "上传")] }));
  backend.on("getuploadurl", () => ({ upload_param: "fixture-cdn-query", upload_full_url: backend.base + "/cdn/upload" }));
  backend.on("cdn/upload", (_, res) => {
    if (backend.seen("cdn/upload").length > 1) res.setHeader("x-encrypted-param", "fixture-cdn-receipt");
    res.end();
  });
  backend.on("sendmessage", () => ({ message_id: "m" + backend.seen("sendmessage").length }));
  const adapter = createWeixinAdapter({ dataDir, config: { ...backend.config, maxMediaBytes: 100 } });
  t.after(() => adapter.stop());
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.messages.length === 1);
  const path = join(dataDir, "pic.png");
  const bmpPath = join(dataDir, "other.bmp");
  writeFileSync(path, png);
  writeFileSync(bmpPath, "BM普通文件");
  const result = await adapter.send({
    key: "files", conversation: "alice", text: "说明",
    attachments: [{ kind: "image", path, mime: "image/png" }, { kind: "image", path: bmpPath, mime: "image/bmp" }],
  });
  assert.deepEqual(result, { ok: true, messageIds: ["m1", "m2", "m3"] });
  const slots = backend.seen("getuploadurl");
  const uploads = backend.seen("cdn/upload");
  assert.deepEqual(slots.map((call) => call.body.media_type), [1, 3]);
  assert.equal(uploads.length, 3);
  assert.equal(slots[0].body.rawfilemd5, createHash("md5").update(png).digest("hex"));
  assert.equal(slots[0].body.filesize, uploads[0].bytes.length);
  assert.ok(uploads.every((call) => !call.headers.authorization && call.headers["content-type"] === "application/octet-stream"));
  const decrypt = createDecipheriv("aes-128-ecb", Buffer.from(slots[0].body.aeskey, "hex"), null);
  assert.deepEqual(Buffer.concat([decrypt.update(uploads[1].bytes), decrypt.final()]), png);
  assert.deepEqual(backend.seen("sendmessage").map((call) => call.body.msg.item_list[0].type), [1, 2, 4]);

  backend.on("cdn/upload", (_, res) => { res.writeHead(404).end(); });
  const denied = await adapter.send({ key: "cdn-reject", conversation: "alice", text: "",
    attachments: [{ kind: "image", mime: "image/png", path }] });
  assert.ok(!denied.ok && denied.reason === "network");
  assert.equal(backend.seen("cdn/upload").length, 4);
  const missing = await adapter.send({ key: "missing-file", conversation: "alice", text: "",
    attachments: [{ kind: "file", mime: "text/plain", path: join(dataDir, "missing") }] });
  assert.ok(!missing.ok && missing.reason === "unsupported");
  assert.equal(backend.seen("sendmessage").length, 3);
});

test("Markdown 降级保留支持的语法，长代码块续条自动闭合", () => {
  const input = "##### 标题\n**粗体** *中文* _English_ ![图片](https://a) [地址](https://b) [https://c](https://c)\n`*代码*`";
  assert.equal(filterMarkdown(input), "标题\n**粗体** 中文 _English_ 图片（https://a） 地址（https://b） https://c\n`*代码*`");
  const parts = splitMarkdown("开头\n\n```ts\n" + "😀".repeat(15) + "\n```\n结尾", 16);
  assert.equal(parts[0], "开头\n\n");
  assert.ok(parts.at(-1)?.endsWith("结尾"));
  assert.ok(parts.every((part) => [...part].length <= 16));
  assert.ok(parts.slice(1).every((part) => part.startsWith("```ts\n") && part.includes("\n```")));
  assert.equal(parts.join("").match(/😀/g)?.length, 15);
});

test("Markdown 普通段落先填满已有消息，条数接近理论下限", () => {
  const limit = 80;
  const prefix = "短段落。\n\n```ts\nok()\n```\n";
  const text = prefix + "长".repeat(130);
  const parts = splitMarkdown(text, limit);
  const minimum = Math.ceil([...text].length / limit);
  assert.ok(parts.length >= minimum && parts.length <= minimum + 1);
  assert.equal(parts[0], prefix + "长".repeat(limit - [...prefix].length));
  assert.equal(parts.join(""), text);

  const lines = splitMarkdown(prefix + "甲".repeat(20) + "\n" + "乙".repeat(50) + "\n" + "丙".repeat(20), limit);
  assert.equal(lines[0], prefix + "甲".repeat(20) + "\n");
  const smallRoom = splitMarkdown("短".repeat(65) + "\n```\nx\n```\n" + "长".repeat(81), limit);
  assert.equal(smallRoom[0], "短".repeat(65) + "\n```\nx\n```\n");
});

test("Markdown 长代码块先把能放下的完整代码行填进已有消息", () => {
  const limit = 27;
  const code = "```ts\n" + "123456\n".repeat(4) + "```\n";
  const parts = splitMarkdown("开头\n\n" + code + "结尾", limit);
  assert.equal(parts[0], "开头\n\n```ts\n123456\n123456\n```");
  assert.equal(parts[1], "```ts\n123456\n123456\n```\n结尾");
});

test("Markdown 拆条后行内反引号不会被当成围栏", () => {
  const plain = "a".repeat(12) + "```\n直";
  assert.deepEqual(splitMarkdown(plain, 12), ["a".repeat(11), "a```\n直"]);
  const code = "```ts\nabcde```\n```\n";
  assert.deepEqual(splitMarkdown(code, 15), ["~~~ts\nabcde\n~~~", "~~~ts\n```\n~~~\n"]);
});

test("Markdown 固定种子 200 组混合内容，检查长度、围栏、原文与 emoji", () => {
  let seed = 0x13579bdf;
  const random = (max: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor(seed / 2 ** 32 * max);
  };
  const emoji = ["👩🏽‍💻", "👨‍👩‍👧‍👦", "🇨🇳", "👍🏽", "😺"];
  const alphabet = ["字", "x", "。", " ", ...emoji];
  const line = (max: number) => Array.from({ length: random(max) + 1 }, () => alphabet[random(alphabet.length)]).join("");
  const fences = /^ {0,3}(`{3,}|~{3,})([^\n]*)\n?$/;

  for (let sample = 0; sample < 200; sample++) {
    const limit = 22 + random(90);
    let text = "";
    for (let block = 0, count = 3 + random(10); block < count; block++) {
      if (block % 2 === 0) {
        text += Array.from({ length: 1 + random(5) }, () => line(limit)).join("\n") + "\n\n";
      } else {
        const fence = (random(2) ? "`" : "~").repeat(3 + random(3));
        text += fence + "ts\n" + Array.from({ length: random(7) }, () => line(limit) + "\n").join("") + fence + "\n";
      }
    }
    if (random(2)) text += line(limit);
    const parts = splitMarkdown(text, limit);
    assert.ok(parts.every((part) => part.length && [...part].length <= limit), `第 ${sample + 1} 组长度`);
    for (const e of emoji) {
      assert.equal(parts.reduce((total, part) => total + part.split(e).length - 1, 0), text.split(e).length - 1,
        `第 ${sample + 1} 组 emoji ${e}`);
    }

    let offset = 0;
    for (const part of parts) {
      let opened = "";
      const lines = part.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      for (const [index, entry] of lines.entries()) {
        const marker = fences.exec(entry);
        if (marker) {
          if (opened) {
            assert.ok(marker[1][0] === opened[0] && marker[1].length >= opened.length && !marker[2].trim(),
              `第 ${sample + 1} 组闭合围栏`);
            opened = "";
          } else {
            assert.equal(marker[2], "ts", `第 ${sample + 1} 组打开围栏`);
            opened = marker[1];
          }
          if (text.startsWith(entry, offset)) offset += entry.length;
          continue;
        }
        // 超长单行会在续条围栏前补换行。输入里原有的换行仍必须逐个对上。
        const synthetic = opened && entry.endsWith("\n") && !text.startsWith(entry, offset);
        if (synthetic) assert.ok(fences.test(lines[index + 1] ?? ""), `第 ${sample + 1} 组补换行的位置`);
        const payload = synthetic ? entry.slice(0, -1) : entry;
        assert.ok(text.startsWith(payload, offset), `第 ${sample + 1} 组字节位置 ${offset}`);
        offset += payload.length;
      }
      assert.equal(opened, "", `第 ${sample + 1} 组未闭合围栏`);
    }
    assert.equal(offset, text.length, `第 ${sample + 1} 组完整原文`);
  }
});

test("CDN 慢上传按密文大小延长超时", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  backend.on("getupdates", () => backend.seen("getupdates").length === 1 ? { msgs: [sampleMessage("1", "上传")] } : {});
  backend.on("getuploadurl", () => ({ upload_full_url: backend.base + "/cdn/upload" }));
  backend.on("cdn/upload", async (_, res) => {
    await wait(200);
    res.setHeader("x-encrypted-param", "fixture-cdn-receipt");
    res.end();
  });
  backend.on("sendmessage", () => ({ message_id: "ok" }));
  const adapter = createWeixinAdapter({ dataDir, config: { ...backend.config, mediaIdleTimeoutMs: 60 } });
  t.after(() => adapter.stop());
  const events = createSink();
  await adapter.start(events.sink);
  await until(() => events.messages.length === 1);
  const path = join(dataDir, "large.bin");
  writeFileSync(path, Buffer.alloc(16 * 1024));
  const result = await adapter.send({ key: "slow-cdn", conversation: "alice", text: "",
    attachments: [{ kind: "file", mime: "application/octet-stream", path }],
  });
  assert.deepEqual(result, { ok: true, messageIds: ["ok"] });
  assert.equal(backend.seen("cdn/upload").length, 1);
});

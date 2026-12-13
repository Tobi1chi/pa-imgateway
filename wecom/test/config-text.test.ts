import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { createWeComAdapter, loadConfig } from "../src/index.ts";
import { cardSubtitle, clip, maxBytes, partialText, splitMarkdown, stripMention } from "../src/text.ts";

function temp() {
  mkdirSync(resolve(".tmp"), { mode: 0o700, recursive: true });
  return mkdtempSync(resolve(".tmp", "wecom-unit-"));
}

test("配置诊断、许可、默认能力和公开接口", t => {
  const dir = temp();
  const path = join(dir, "config.json");
  const missing = loadConfig(dir);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.detail, /config\.json.*企业微信管理后台/);
  writeFileSync(path, "{");
  const malformed = loadConfig(dir);
  if (!malformed.ok) assert.match(malformed.detail, /JSON/);
  writeFileSync(path, '{"botId":"  " }');
  const incomplete = loadConfig(dir);
  if (!incomplete.ok) assert.match(incomplete.detail, /botId、secret/);
  const warn = t.mock.method(console, "warn", () => {});
  writeFileSync(path, JSON.stringify({ botId: " b ", secret: " fixture ", welcome: "", dataDir: "/elsewhere" }));
  const loaded = loadConfig(dir);
  assert.ok(loaded.ok);
  assert.equal(loaded.config.dataDir, dir);
  assert.equal(loaded.config.botId, "b");
  assert.equal(loaded.config.welcome, "");
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(String(warn.mock.calls[0].arguments[0]), /fixture/);
  const a = createWeComAdapter(loaded.config);
  assert.equal(a.id, "wecom");
  assert.deepEqual(a.capabilities, {
    markdown: true, buttons: true, edit: true, typing: true, threads: false,
    inbound: ["text", "image", "voice", "file"], outbound: ["text", "image", "voice", "file"],
    maxTextLength: 6820, proactive: { mode: "unknown" }, idempotentSend: true, editNeedsPartial: true,
  });
});

test("CLI init 使用 0600，保留已有内容，check 没填配置时返回 1", () => {
  const dir = temp();
  const run = (cmd: string) => spawnSync(process.execPath, ["bin/pa-wecom.ts", cmd, "--data-dir", dir], { encoding: "utf8" });
  const init = run("init");
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /已创建/);
  assert.equal(statSync(join(dir, "config.json")).mode & 0o777, 0o600);
  assert.match(run("init").stdout, /保留原有配置/);
  const check = run("check");
  assert.equal(check.status, 1);
  assert.match(check.stderr, /botId、secret/);
});

test("Markdown 按 UTF-8 字节拆分并保护跨片代码围栏", () => {
  const intro = "第一段。".repeat(950) + "\n\n";
  const code = "```ts\n" + "中🙂".repeat(11_000) + "\n```\n\n";
  const end = "结束。";
  const pieces = splitMarkdown(intro + code + end);
  assert.ok(pieces[0] === intro, "第一片应在段落结尾切开");
  assert.ok(pieces.length > 3);
  assert.ok(pieces.every(piece => Buffer.byteLength(piece) <= maxBytes && !piece.includes("�")));
  for (const piece of pieces.slice(1)) {
    assert.match(piece, /^```ts\n/);
    assert.equal(piece.match(/^```/gm)?.length, 2);
  }
  assert.equal(pieces.join("").match(/中/gu)?.length, 11_000);
  assert.equal(pieces.join("").match(/🙂/gu)?.length, 11_000);
  const plain = "😀".repeat(15_000);
  assert.equal(splitMarkdown(plain).join(""), plain);
  assert.ok(Buffer.byteLength(partialText(plain)) <= maxBytes);
  assert.ok(partialText(plain).endsWith("…"));
  assert.deepEqual(splitMarkdown(""), []);
});

test("ASCII 按字符上限拆分及截断，仍优先在段落边界拆分", () => {
  const intro = "x".repeat(4_000) + "\n\n";
  const text = intro + "y".repeat(14_000);
  const chunks = splitMarkdown(text);
  assert.equal(chunks[0], intro);
  assert.equal(chunks.join(""), text);
  assert.ok(chunks.every(chunk => chunk.length <= 6820 && Buffer.byteLength(chunk) <= maxBytes));
  assert.equal(partialText(text).length, 6820);
  assert.ok(partialText(text).endsWith("…"));
});

test("群内 @ 名字包含空格及标点，卡片文案按字符截断", () => {
  assert.equal(stripMention(" @我的 帮手：  你好 @朋友", "我的 帮手"), "你好 @朋友");
  assert.equal(stripMention("@A+B (机器人) yes", "A+B (机器人)"), "yes");
  assert.equal(stripMention("＠机器人　选择"), "选择");
  assert.equal(stripMention("@别的 好", "名字"), "@别的 好");
  assert.equal(clip("🧪".repeat(11), 10), "🧪".repeat(9) + "…");
  assert.ok(cardSubtitle("确认后继续？"));
  assert.ok(!cardSubtitle("**重要**"));
  assert.ok(!cardSubtitle("第一段\n\n第二段"));
});

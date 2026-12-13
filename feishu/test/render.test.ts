import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cards, renderExample } from "../scripts/cards.ts";
import { loadFeishuConfig } from "../src/config.ts";
import { renderOutbound } from "../src/render.ts";

const config = { appId: "cli_example", appSecret: "example" };
const message = { key: "render", conversation: "oc_test" };
const content = (rendered: { content: string }) => JSON.parse(rendered.content);
const size = (rendered: object) => Buffer.byteLength(JSON.stringify(rendered));

test("auto 把简短定稿发成气泡；topic 不触发卡片，partial 始终使用卡片", () => {
  assert.deepEqual(renderOutbound({ ...message, text: "你好" }, config), [{ msg_type: "text", content: '{"text":"你好"}' }]);
  for (const extra of [{ topic: "讨论" }, { presentation: { kind: "reply" as const } },
    { topic: "讨论", presentation: { kind: "reply" as const }, partial: false }]) {
    assert.equal(renderOutbound({ ...message, text: "谢谢，收到了。", ...extra }, config)[0].msg_type, "text");
  }
  for (const input of [
    { text: "### 标题" }, { text: "**重点**", presentation: { kind: "reply" as const } },
    { text: "仍在起草", partial: true }, { text: "", partial: true },
    { text: "批准？", buttons: [{ id: "yes", label: "批准" }] },
  ]) {
    const [rendered] = renderOutbound({ ...message, ...input }, config);
    assert.equal(rendered.msg_type, "interactive");
    assert.equal(content(rendered).schema, "2.0");
    assert.equal(content(rendered).config.update_multi, true);
  }
  assert.equal(renderOutbound({ ...message, text: "**纯文本**" }, { ...config, render: "text" })[0].msg_type, "text");
  assert.equal(renderOutbound({ ...message, text: "仍在起草", partial: true }, { ...config, render: "text" })[0].msg_type, "interactive");
});

test("文本和卡片按实际序列化字节拆分，代码围栏保留，按钮仅在最后一条", () => {
  const payload = '你😀"\\'.repeat(40_000);
  const text = renderOutbound({ ...message, text: payload }, { ...config, render: "text" });
  assert.ok(text.length > 1);
  assert.ok(text.every(part => size(part) <= 140_000));
  assert.equal(text.map(part => content(part).text).join(""), payload);
  const serial = renderOutbound({ ...message, text: "导言\n\n```ts\n" + ("中文\\`行\n".repeat(8_000)) + "```",
    buttons: [{ id: "yes", label: "批准", style: "primary" }] }, config);
  assert.ok(serial.length > 2);
  for (const [index, part] of serial.entries()) {
    assert.ok(size(part) <= 27_000);
    const elements = content(part).body.elements;
    const buttons = elements.find((el: { tag: string }) => el.tag === "column_set");
    if (index === serial.length - 1) assert.deepEqual(buttons.columns[0].elements[0].behaviors[0].value, { pa: 1, b: "yes" });
    else assert.equal(buttons, undefined);
    const markdown = elements[0].content;
    if (String(markdown).startsWith("```")) assert.match(markdown, /^```ts\n[\s\S]*\n```$/);
  }
});

test("卡片 Markdown 转换标题、外链图片、HTML，并将第六张表降级", () => {
  const table = "| A | B |\n| --- | --- |\n| 1 | 2 |";
  const [rendered] = renderOutbound({ ...message,
    text: ["#### 四级标题", "![图](https://example.test/a.png)", "<at id=all></at><script>alert(1)</script>", ...Array(6).fill(table)].join("\n\n"),
  }, config);
  const markdown = content(rendered).body.elements[0].content;
  assert.match(markdown, /\*\*四级标题\*\*/);
  assert.match(markdown, /\[图片：图\]/);
  assert.match(markdown, /&lt;at/);
  assert.doesNotMatch(markdown, /<at|<script|https:\/\/example/);
  assert.equal(markdown.match(/```/g)?.length, 2);
  const [plain] = renderOutbound({ ...message, text: "<at user_id=all>all</at>" }, config);
  assert.doesNotMatch(content(plain).text, /<\/?at/);
});

test("审批和通知标题不重复；详略布局和手机端等宽按钮可从 JSON 验证", () => {
  const detail = JSON.parse(renderExample("approval-detail", cards["approval-detail"]));
  assert.equal(JSON.stringify(detail).match(/给老王发邮件，可以吗？/g)?.length, 1);
  assert.equal(detail.header.title.content, "给老王发邮件，可以吗？");
  assert.match(detail.body.elements[0].content, /收件人[\s\S]+主题[\s\S]+正文摘要/);
  const footer = detail.body.elements.find((el: { tag: string }) => el.tag === "div").text;
  assert.deepEqual([footer.text_color, footer.text_size], ["grey", "notation"]);
  assert.match(footer.content, /30 分钟内没回/);

  const compact = JSON.parse(renderExample("approval-compact", cards["approval-compact"]));
  assert.equal(compact.header, undefined);
  assert.deepEqual(compact.body.elements.map((el: { tag: string }) => el.tag), ["div", "collapsible_panel", "column_set"]);
  assert.equal(compact.body.elements[0].text.content, detail.header.title.content);
  assert.equal(compact.body.elements[1].expanded, false);
  assert.match(compact.body.elements[1].elements[0].content, /正文摘要/);
  const notice = JSON.parse(renderExample("notice", cards.notice));
  assert.equal(JSON.stringify(notice).match(/交付复盘还有 10 分钟/g)?.length, 1);
  for (const card of [detail, compact, notice]) {
    const row = card.body.elements.at(-1);
    assert.equal(row.flex_mode, "none");
    assert.equal(row.columns.length, 2);
    for (const col of row.columns) {
      assert.deepEqual([col.width, col.weight], ["weighted", 1]);
      assert.deepEqual([col.elements[0].width, col.elements[0].size], ["fill", "large"]);
    }
  }
});

test("八张示例和预览说明随渲染更新，审批三种结果均保留摘要", () => {
  const guide = readFileSync(new URL("../examples/cards/README.md", import.meta.url), "utf8");
  assert.match(guide, /JSON 编辑区/);
  assert.equal(Object.keys(cards).length, 8);
  for (const [name, example] of Object.entries(cards)) {
    assert.ok(guide.includes(name + ".json"));
    assert.equal(readFileSync(new URL(`../examples/cards/${name}.json`, import.meta.url), "utf8"), renderExample(name, example), name);
  }
  for (const name of ["approval-decided", "approval-rejected", "approval-expired"]) {
    const card = JSON.parse(renderExample(name, cards[name]));
    assert.match(card.header.title.content, /已同意|已拒绝|已过期/);
    assert.match(card.body.elements[0].content, /正文摘要/);
    assert.doesNotMatch(JSON.stringify(card), /"tag":"button"/);
  }
});

test("配置缺失和格式错误可读，非 0600 发出提醒但可读取", async t => {
  mkdirSync(".tmp", { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(".tmp", "config-"));
  const file = join(dir, "config.json");
  assert.match(JSON.stringify(loadFeishuConfig(dir)), /config\.json/);
  writeFileSync(file, "{", { mode: 0o600 });
  assert.match(JSON.stringify(loadFeishuConfig(dir)), /JSON 格式/);
  writeFileSync(file, '{"appId":"fake"}');
  assert.match(JSON.stringify(loadFeishuConfig(dir)), /appSecret/);
  writeFileSync(file, JSON.stringify({ ...config, rateLimits: { conversationQps: 0 } }));
  assert.match(JSON.stringify(loadFeishuConfig(dir)), /QPS/);
  writeFileSync(file, JSON.stringify(config));
  chmodSync(file, 0o644);
  const warning = t.mock.method(process, "emitWarning", () => {});
  assert.deepEqual(loadFeishuConfig(dir), { ok: true, config });
  assert.match(String(warning.mock.calls[0].arguments[0]), /0600/);
});

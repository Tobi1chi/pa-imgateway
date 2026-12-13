import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentPreview } from "../src/argument-preview.ts";

test("审批参数按字段展示，换行成引用，长文本截断，嵌套参数打码", () => {
  const preview = argumentPreview(JSON.stringify({
    to: "老王", body: "第一行\n第二行\n" + "长".repeat(305),
    headers: { authorization: "fixture-only", mode: "测试" }, apiKey: "fixture-private",
  }));
  assert.match(preview, /^\*\*to\*\*： 老王$/m);
  assert.match(preview, /\*\*body\*\*：\n> 第一行\n> 第二行\n> 长+…/);
  assert.equal((preview.match(/长/g) ?? []).length, 291);
  assert.match(preview, /\*\*headers\*\*：\n```json\n\{"authorization":"•••","mode":"测试"\}\n```/);
  assert.match(preview, /\*\*apiKey\*\*： •••/);
  assert(!preview.includes("fixture-"));
  assert.equal(argumentPreview("{fixture-invalid"), "这次的工具参数没法预览。");
});

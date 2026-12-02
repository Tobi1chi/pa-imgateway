import assert from "node:assert/strict";
import { test } from "node:test";
import { removesFiles } from "../src/approval.ts";
import { configSchema } from "../src/settings.ts";

test("审批配置保留各动作独立开关，并识别 DSH shell 的常用文件删除动作", () => {
  const { approval } = configSchema({ approval: { rules: { externalMail: false, deleteFile: true } } });
  assert.deepEqual(approval.rules.get(), { externalMail: false, submitForm: true, browserLogin: true, deleteFile: true });
  assert.equal(removesFiles("bash", { command: "cd work && trash draft.txt" }), true);
  assert.equal(removesFiles("bash", { command: "find workspace -name '*.bak' -delete" }), true);
  assert.equal(removesFiles("pwsh", { command: "Remove-Item old.txt" }), true);
  assert.equal(removesFiles("bash", { command: "echo 'trash draft.txt'" }), false);
  assert.equal(removesFiles("mail_send", { command: "trash draft.txt" }), false);
});

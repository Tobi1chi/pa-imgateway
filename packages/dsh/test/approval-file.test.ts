import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalFile } from "../src/approval-file.ts";

test("DSH 内置文件工具使用 file_path，补丁使用 input，标题只取文件名", () => {
  for (const name of ["write", "edit", "read", "read_image"]) {
    assert.equal(approvalFile(name, JSON.stringify({ file_path: "/workspace/project/计划.txt" })), "计划.txt");
    assert.equal(approvalFile(name, JSON.stringify({ file_path: "C:\\work\\notes.md" })), "notes.md");
  }
  const patch = "*** Begin Patch\n*** Update File: src/config.ts\n@@\n-old\n+new\n*** End Patch";
  assert.equal(approvalFile("apply_patch", JSON.stringify({ input: patch })), "config.ts");
  assert.equal(approvalFile("bash", JSON.stringify({ command: "example", file_path: "/workspace/sample.txt" })), undefined);
  assert.equal(approvalFile("write", "bad JSON"), undefined);
});

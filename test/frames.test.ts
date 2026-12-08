import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvalFrame, approvalOutcome, deliverFrames, parseClientFrame, splitText, stateForButton, tierOf,
} from "../src/core/frames.ts";

const hello = { t: "hello", v: 1, token: "synthetic-token", device: { id: "phone-1", name: "测试手机", platform: "ios" }, lastSeq: 0 };

test("合法帧逐个通过校验", () => {
  assert.deepEqual(parseClientFrame(JSON.stringify(hello)), hello);
  assert.deepEqual(parseClientFrame('{"t":"ack","seq":7}'), { t: "ack", seq: 7 });
  assert.deepEqual(parseClientFrame('{"t":"ping","ts":1700000000000}'), { t: "ping", ts: 1700000000000 });
  assert.deepEqual(parseClientFrame('{"t":"pong","ts":"2026-01-01T00:00:00Z"}'), { t: "pong", ts: "2026-01-01T00:00:00Z" });
  assert.deepEqual(parseClientFrame('{"t":"action","clientId":"c-1","key":"k","buttonId":"b"}'),
    { t: "action", clientId: "c-1", key: "k", buttonId: "b" });
  const message = parseClientFrame(JSON.stringify({
    t: "message", clientId: "5d0c1e9e-0000-4000-8000-000000000001", text: "你好", replyTo: "k1", topic: "旅行",
    attachments: [{ id: "file_1", kind: "image", mime: "IMAGE/PNG", name: "a.png" }], extra: "忽略",
  }));
  assert.deepEqual(message, {
    t: "message", clientId: "5d0c1e9e-0000-4000-8000-000000000001", text: "你好", replyTo: "k1", topic: "旅行",
    attachments: [{ id: "file_1", kind: "image", mime: "image/png", name: "a.png" }],
  });
  assert.deepEqual(parseClientFrame('{"t":"message","clientId":"c","text":""}'), { t: "message", clientId: "c", text: "", attachments: [] });
});

test("格式不对的帧报 bad-frame，版本不对报 version", () => {
  const bad = [
    "不是 JSON", "[]", "{}", '{"t":"nope"}', '{"t":"ack","seq":-1}', '{"t":"ack","seq":1.5}', '{"t":"ping"}',
    '{"t":"message","text":"缺 clientId"}', '{"t":"message","clientId":"c"}', '{"t":"message","clientId":"带 空格","text":"x"}',
    '{"t":"message","clientId":"c","text":"x","attachments":[{"id":"../etc","kind":"image","mime":"image/png"}]}',
    '{"t":"message","clientId":"c","text":"x","attachments":[{"id":"f","kind":"video","mime":"video/mp4"}]}',
    '{"t":"message","clientId":"c","text":"x","attachments":{}}',
    '{"t":"action","clientId":"c","key":"k"}',
    JSON.stringify({ ...hello, v: "1" }), JSON.stringify({ ...hello, token: "" }), JSON.stringify({ ...hello, lastSeq: "0" }),
    JSON.stringify({ ...hello, device: { ...hello.device, platform: "web" } }),
    JSON.stringify({ ...hello, device: { ...hello.device, id: "有空格 的id" } }),
  ];
  for (const raw of bad) assert.equal((parseClientFrame(raw) as { error?: string }).error, "bad-frame", raw);
  assert.equal((parseClientFrame(JSON.stringify({ ...hello, v: 2 })) as { error?: string }).error, "version");
});

test("设备名去掉控制字符，空名按平台补默认", () => {
  const frame = parseClientFrame(JSON.stringify({ ...hello, device: { id: "p", name: "  \u0007\n ", platform: "ios" } }));
  assert.equal("device" in frame && frame.device.name, "iPhone");
});

test("长文本拆分后能拼回原文，不拆开代理对", () => {
  const text = "第一段\n" + "😀".repeat(30) + "\n尾巴";
  const parts = splitText(text, 11);
  assert.equal(parts.join(""), text);
  assert(parts.every(part => part.length <= 11));
  assert(parts.every(part => !/[\uD800-\uDBFF]$/.test(part)));
  assert.deepEqual(splitText("短", 10), ["短"]);
});

test("deliver 的 kind、tier 和拆分键", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const [reply] = deliverFrames({ key: "k", conversation: "p", text: "好", presentation: { kind: "reply" } }, [], 100, at);
  assert.deepEqual(reply, { t: "deliver", key: "k", text: "好", kind: "reply", tier: 2, at });
  assert.equal(tierOf({ key: "k", conversation: "p", text: "", presentation: { kind: "notice", tone: "danger" } }), 3);
  assert.equal(tierOf({ key: "k", conversation: "p", text: "", presentation: { kind: "notice", tone: "warning" } }), 3);
  assert.equal(tierOf({ key: "k", conversation: "p", text: "" }), 2);
  const parts = deliverFrames({ key: "k", conversation: "p", text: "x".repeat(25), buttons: [{ id: "a", label: "A" }], topic: "t" }, [], 10, at);
  assert.deepEqual(parts.map(p => p.key), ["k", "k#2", "k#3"]);
  assert.equal(parts[0].t === "deliver" && parts[0].kind, "notice");
  assert(parts[0].t === "deliver" && parts[0].buttons && parts[1].t === "deliver" && !parts[1].buttons);
  assert(parts.every(p => p.t === "deliver" && p.topic === "t"));
});

test("审批卡和审批结果", () => {
  const card = approvalFrame({
    key: "approval:1", conversation: "p", text: "发邮件给示例公司\n\n理由\n\n工具：mail.send",
    buttons: [{ id: "tok12345.allow", label: "同意" }], presentation: { kind: "approval", title: "发邮件给示例公司", tone: "warning" },
  }, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(card, {
    t: "approval", key: "approval:1", title: "发邮件给示例公司", body: "理由\n\n工具：mail.send",
    buttons: [{ id: "tok12345.allow", label: "同意" }], at: "2026-01-01T00:00:00.000Z",
  });
  const result = (text: string) => approvalOutcome({ key: 'approval:1:result:["app","local","p","approval:1"]', conversation: "p", text });
  assert.deepEqual(result("⌛ 等了 30 分钟没回，我就先不做了\n\n标题"), { key: "approval:1", state: "expired" });
  assert.deepEqual(result("在网页上处理了 · 10:00\n\n标题"), { key: "approval:1", state: "handled-elsewhere" });
  assert.deepEqual(result("已同意：标题"), { key: "approval:1", state: "approved" });
  assert.deepEqual(approvalOutcome({ key: "approval:1:late", conversation: "p", text: "这条审批已经过期了。" }), { key: "approval:1", state: "expired" });
  assert.equal(approvalOutcome({ key: "approval:1", conversation: "p", text: "x" }), undefined);
  assert.equal(stateForButton("tok12345.allow"), "approved");
  assert.equal(stateForButton("reject"), "rejected");
  assert.equal(stateForButton("tok12345.revise"), "rejected");
  assert.equal(stateForButton("tok12345.other"), undefined);
});

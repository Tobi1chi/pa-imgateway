import assert from "node:assert/strict";
import { test } from "node:test";
import { BotError, botRequest, checkBot } from "../src/api.ts";
import { loadAccount, readConfig } from "../src/config.ts";
import { fakeBackend, fixtureDir } from "./fake-backend.ts";

test("errmsg 保留原文，去控制字符、遮蔽请求字段与长串，再按 120 字截断", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  const token = "tok.test+1";
  const context = "ctx.test+2";
  const ticket = "ticket.test+3";
  const user = "user.test+4";
  const longToken = "abcdefghijklmnopqrstuvwx+=";
  backend.login(dataDir, "demo-bot", token);
  backend.on("sendtyping", () => ({ ret: 7, errmsg: `诊\x00断\u200b信息 ${token} ${context} ${ticket} ${user} test-owner ${longToken} ${"😺".repeat(120)}` }));
  const response = await botRequest((loadAccount(dataDir) ?? assert.fail("Expected loadAccount")), readConfig(dataDir, backend.config), "sendtyping",
    { ilink_user_id: user, context_token: context, typing_ticket: ticket }, new AbortController().signal);
  assert.ok(response.errmsg?.startsWith("诊断信息 *** *** *** *** *** *** "));
  assert.equal([...(response.errmsg ?? assert.fail("Expected response.errmsg"))].length, 120);
  assert.throws(() => checkBot(response), (error) => error instanceof BotError && error.errmsg === response.errmsg);
});

test("频控只按 ret=-2 和脱敏前的限定关键词识别", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  const cases = [
    [{ ret: -2, errmsg: "too many" }, true],
    [{ ret: -2, errmsg: "request rate-limit" }, true],
    [{ ret: -2, errmsg: "请求频繁" }, true],
    [{ ret: -2, errmsg: "operation limited" }, true],
    [{ ret: -2, errmsg: "update frequency; limit is absent" }, false],
    [{ ret: 7, errmsg: "too frequent" }, false],
    [{ errcode: -2, errmsg: "rate limit" }, false],
  ] as const;
  const account = loadAccount(dataDir);
  assert.ok(account != null);
  const config = readConfig(dataDir, backend.config);
  for (const [payload, limited] of cases) {
    backend.on("sendmessage", () => payload);
    const response = await botRequest(account, config, "sendmessage", {
      msg: { context_token: "too many", to_user_id: "receiver" },
    }, new AbortController().signal);
    assert.equal(response.rateLimited, limited);
    if (payload.errmsg === "too many") assert.equal(response.errmsg, "***");
  }
});

import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAccount, loginWeixin, type LoginUi } from "../src/index.ts";
import { fakeBackend, fixtureDir } from "./fake-backend.ts";

function ui(overrides: Partial<LoginUi> = {}): LoginUi {
  return { askOwner: async () => "self", showQr() {}, askPin: async () => "1234", say() {}, ...overrides };
}

test("本人登录按协议取码、校验 PIN、切换可信主机，并原子保存账号", async (t) => {
  const backend = await fakeBackend(t);
  const redirected = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir);
  const prompts: number[] = [];
  const shown: string[] = [];
  let polls = 0;
  backend.on("get_bot_qrcode", () => ({ qrcode: "fixture-code", qrcode_img_content: "fixture-content" }));
  backend.on("get_qrcode_status", () => [
    { status: "confirmed_but_need_verifycode" },
    { status: "need_verifycode" },
    { status: "scaned" },
    { status: "scaned_but_redirect", redirect_host: new URL(redirected.base).host },
  ][polls++]);
  redirected.on("get_qrcode_status", () => ({ status: "confirmed", bot_token: "fixture-new-credential",
    ilink_bot_id: "new-account", ilink_user_id: "owner", baseurl: redirected.base }));
  const result = await loginWeixin({ dataDir, config: backend.config, verifyPin: true, sleep: async () => {},
    ui: ui({
      showQr(_, kind) { shown.push(kind); },
      async askPin(attempt) {
        prompts.push(attempt);
        return ["", "abc", "111", "222"][prompts.length - 1];
      },
    }),
  });
  assert.equal(result.status, "confirmed");
  assert.deepEqual(shown, ["bind"]);
  assert.deepEqual(prompts, [1, 1, 1, 2]);
  const [qr] = backend.seen("get_bot_qrcode");
  assert.equal(qr.method, "POST");
  assert.equal(qr.url.searchParams.get("bot_type"), "3");
  assert.deepEqual(Object.keys(qr.body).sort(), ["bot_spam_business_data", "local_token_list"]);
  assert.ok(qr.body.local_token_list.length === 1);
  assert.ok(Buffer.from(qr.body.bot_spam_business_data, "base64").toString() === '{"verify_pin":1}');
  assert.equal(qr.headers.authorizationtype, "ilink_bot_token");
  assert.equal(qr.headers.authorization, undefined);
  assert.equal(qr.headers["user-agent"], undefined);
  assert.equal(qr.headers["ilink-app-clientversion"], "196608");
  const statusCalls = backend.seen("get_qrcode_status");
  assert.deepEqual(statusCalls.map((call) => call.url.searchParams.has("verify_code")), [false, true, true, false]);
  assert.ok(statusCalls.every(({ headers }) => !headers.authorization && !headers.authorizationtype && !headers["x-wechat-uin"]));
  assert.equal(loadAccount(dataDir)?.ilinkBotId, "new-account");
  assert.equal(loadAccount(dataDir)?.baseUrl, redirected.base);
  assert.equal(statSync(join(dataDir, "pa-imgateway", "weixin", "account.json")).mode & 0o777, 0o600);
});

test("他人登录重取一次无效实名 ticket，拒绝未获授权的跳转地址", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  let now = 1_800_000_000_000;
  let issued = 0;
  const ownerSteps: string[] = [];
  const ticket = () => String(issued).repeat(32);
  backend.on("security/acct/botrealnameverifycgi", (call) => {
    if (call.url.searchParams.get("step") === "get_auth_url") {
      issued++;
      return { data: { bot_spam_ticket: ticket(), auth_url: "liteapp://example", expire_time: String(now / 1000 + 300) } };
    }
    return { data: { auth_status: issued === 1 ? "3" : "1" } };
  });
  backend.on("get_bot_qrcode", () => ({ qrcode: "fixture", qrcode_img_content: "fixture-bind" }));
  let poll = 0;
  backend.on("get_qrcode_status", () => ++poll === 1 ? { status: "scaned_but_redirect", redirect_host: "http://name@" + new URL(backend.base).host }
    : { status: "confirmed", bot_token: "fixture-credential", ilink_bot_id: "test-bot", baseurl: "https://example.invalid" });
  const result = await loginWeixin({
    dataDir, config: backend.config, now: () => now, sleep: async (ms) => { now += ms; },
    ui: ui({ askOwner: async () => "other", showQr(_, kind) { ownerSteps.push(kind); } }),
  });
  assert.equal(result.status, "confirmed");
  assert.deepEqual(ownerSteps, ["realname", "realname", "bind"]);
  const requests = backend.seen("security/acct/botrealnameverifycgi");
  assert.equal(requests.length, 4);
  assert.equal(requests[0].url.searchParams.get("plugin_version"), "3.0.0/pa-weixin-0.1.0");
  assert.ok(requests.every(({ headers }) => headers.accept === "application/json" && !headers.authorization && !headers["ilink-app-id"]));
  const [qr] = backend.seen("get_bot_qrcode");
  assert.ok(qr.body.bot_spam_ticket === ticket());
  assert.equal(qr.body.bot_spam_business_data, undefined);
  assert.equal(loadAccount(dataDir)?.baseUrl, backend.base);
});

test("立即回 wait 时退避，一次风险提示后到时退出且不写账号", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.on("get_bot_qrcode", () => ({ qrcode: "fixture", qrcode_img_content: "fixture" }));
  backend.on("get_qrcode_status", () => ({ status: "wait" }));
  const hints: string[] = [];
  const delays: number[] = [];
  let now = 0;
  const result = await loginWeixin({
    dataDir, config: backend.config, now: () => now, ui: ui({ say(text) { hints.push(text); } }),
    sleep: async (ms) => { delays.push(ms); now += 30_000; },
  });
  assert.ok(result.status === "failed" && result.reason === "timeout");
  assert.ok(delays.length > 1 && delays.every((ms) => ms >= 1_000));
  assert.equal(hints.length, 1);
  assert.match(hints[0], /运行环境存在风险/);
  assert.equal(loadAccount(dataDir), undefined);
});

test("过期或 PIN 锁定合计最多取三张码，绑定确认缺字段时保留本机账号", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  backend.login(dataDir, "existing-account");
  backend.on("get_bot_qrcode", () => ({ qrcode: "fixture", qrcode_img_content: "fixture" }));
  let polls = 0;
  backend.on("get_qrcode_status", () => ({ status: ++polls % 2 ? "expired" : "verify_code_blocked" }));
  const options = { dataDir, config: backend.config, ui: ui(), sleep: async () => {} };
  const exhausted = await loginWeixin(options);
  assert.ok(exhausted.status === "failed" && exhausted.reason === "too-many-refreshes");
  assert.equal(backend.seen("get_bot_qrcode").length, 3);
  backend.on("get_qrcode_status", () => ({ status: "confirmed", ilink_bot_id: "incomplete-account" }));
  const incomplete = await loginWeixin(options);
  assert.ok(incomplete.status === "failed" && incomplete.reason === "bad-response");
  assert.equal(loadAccount(dataDir)?.ilinkBotId, "existing-account");
  backend.on("get_qrcode_status", () => ({ status: "binded_redirect" }));
  const bound = await loginWeixin(options);
  assert.ok(bound.status === "already-bound" && bound.hasLocalAccount);
  assert.equal(bound.message, "微信说已经绑定，本机的登录还能用，不用重新扫码。");
  const fresh = await loginWeixin({ ...options, dataDir: fixtureDir(t) });
  assert.ok(fresh.status === "already-bound" && !fresh.hasLocalAccount);
  assert.match(fresh.message, /先在微信里解绑/);
});

test("实名授权被拒绝不请求绑定码，外部取消可结束等待 UI", async (t) => {
  const backend = await fakeBackend(t);
  const dataDir = fixtureDir(t);
  let request = 0;
  backend.on("security/acct/botrealnameverifycgi", () => ++request === 1 ?
    { bot_spam_ticket: "ab".repeat(16), auth_url: "liteapp://example", expire_time: Date.now() / 1000 + 60 } : { auth_status: 2 });
  const denied = await loginWeixin({ dataDir, config: backend.config, ui: ui({ askOwner: async () => "other" }) });
  assert.ok(denied.status === "failed" && denied.reason === "realname-denied");
  assert.equal(backend.seen("get_bot_qrcode").length, 0);
  const abort = new AbortController();
  const pending = loginWeixin({ dataDir, config: backend.config, signal: abort.signal, ui: ui({
    askOwner: () => new Promise(() => {}),
  }) });
  abort.abort();
  const result = await pending;
  assert.ok(result.status === "failed" && result.reason === "aborted");
});

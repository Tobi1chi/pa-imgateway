import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { pairUrl, Store, type Device } from "../src/core/index.ts";
import { eventually, fixture } from "./fake.ts";

const run = promisify(execFile);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC", "base64");

test("Noise 拨号核对设备并区分占线和语音服务不可用", async t => {
  const url = "https://127.0.0.1/#token=fixture&call=1";
  let result: { url: string } | { error: "busy" | "unavailable" } = { url };
  const f = await fixture(t, { startRemoteVoiceCall: () => result });
  await f.adapter.start(f.recorder.sink);
  const phone = f.phone("voice-phone");
  const { body } = await phone.pair(f.code());
  const { token } = body as { token: string };
  const start = (device = phone.id) => fetch(`${phone.base}/pa-app/call`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-pa-remote-device": device, "x-pa-remote-session": "session" },
    body: '{"start":true}',
  });
  assert.equal((await start("other-phone")).status, 403);
  const ok = await start();
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { url });
  result = { error: "busy" };
  assert.equal((await start()).status, 409);
  result = { error: "unavailable" };
  assert.equal((await start()).status, 503);
});

test("配对：有效码换到令牌，只存哈希，并绑定到网关", async t => {
  const bound: Array<Pick<Device, "id" | "name">> = [];
  const f = await fixture(t, { binder: { bind: d => { bound.push(d); return true; }, unbind: () => true } });
  await f.adapter.start(f.recorder.sink);
  const phone = f.phone("phone-a");
  const code = f.code();
  const { status, body } = await phone.pair(code.toLowerCase(), "示例手机");
  assert.equal(status, 200);
  const token = (body as { token: string }).token;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual((body as { agent: unknown }).agent, { name: "猫猫", avatarUrl: "/pa-app/avatar" });
  assert.deepEqual(bound, [{ id: "phone-a", name: "示例手机", platform: "android" }]);
  const database = await readFile(join(f.stateDir, "app.sqlite"));
  assert(!database.includes(Buffer.from(token)), "数据库里不应有明文令牌");
  const store = new Store(f.stateDir);
  assert(store.deviceByToken(createHash("sha256").update(token).digest("hex")));
  store.close();
  await eventually(() => f.recorder.status() === "reconnecting");

  const again = await f.phone("phone-b").pair(code);
  assert.deepEqual(again, { status: 404, body: { error: "not-found" } });
});

test("配对：过期码 410，不存在 404，格式不对 400，方法不对 405，连错太多 429", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = f.phone();
  const expired = f.code(1_000, Date.now() - 5_000);
  assert.deepEqual(await phone.pair(expired), { status: 410, body: { error: "expired" } });
  assert.equal((await phone.pair("ZZZZZZZZ")).status, 404);
  const bad = await fetch(`${phone.base}/pa-app/pair`, { method: "POST", body: JSON.stringify({ code: "X", device: { id: "p" } }) });
  assert.equal(bad.status, 400);
  assert.equal((await fetch(`${phone.base}/pa-app/pair`, { method: "POST", body: "{" })).status, 400);
  assert.equal((await fetch(`${phone.base}/pa-app/pair`)).status, 405);
  for (let i = 0; i < 8; i++) await phone.pair(`WRONG${i}`);
  assert.equal((await phone.pair(f.code())).status, 429);
});

test("同一台手机重新配对后旧令牌失效，旧连接 4401", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online("phone-a");
  const oldToken = phone.token;
  const fresh = f.phone("phone-a");
  assert.equal((await fresh.pair(f.code())).status, 200);
  await eventually(() => phone.closeCode === 4401);
  assert.equal((await phone.upload(Buffer.from("x"), "text/plain", undefined, oldToken)).status, 401);
  await fresh.connect();
});

test("文件：上传要令牌，只能取自己的文件，超限 413", async t => {
  const f = await fixture(t, { config: { maxUploadBytes: 1024 } });
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online("phone-a");
  const other = await f.online("phone-b");
  assert.equal((await phone.upload(Buffer.from("x"), "text/plain", undefined, "")).status, 401);
  assert.equal((await phone.upload(Buffer.from("x"), "text/plain", undefined, "forged")).status, 401);
  const uploaded = await phone.upload(PNG, "image/png", "截图 1.png");
  assert.equal(uploaded.status, 200);
  const id = uploaded.body.id;
  assert.ok(id != null);
  const url = `${phone.base}/pa-app/files/${id}`;
  const mine = await fetch(url, { headers: { authorization: `Bearer ${phone.token}` } });
  assert.equal(mine.status, 200);
  assert.equal(mine.headers.get("content-type"), "image/png");
  assert.match(mine.headers.get("content-disposition") ?? "", /filename\*=UTF-8''%E6%88%AA%E5%9B%BE%201\.png/);
  assert(Buffer.from(await mine.arrayBuffer()).equals(PNG));
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${other.token}` } })).status, 404);
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(`${phone.base}/pa-app/files/..%2Fapp.sqlite`, { headers: { authorization: `Bearer ${phone.token}` } })).status, 404);
  assert.equal((await phone.upload(Buffer.alloc(2048), "application/pdf")).status, 413);

  const clientId = phone.message("看看这张图", { attachments: [{ id, kind: "image", mime: "image/png" }, { id: "missing1", kind: "file", mime: "application/pdf" }] });
  await eventually(() => phone.accepted.has(clientId));
  const m = f.recorder.messages[0];
  assert.equal(m.attachments.length, 1);
  assert.equal(m.attachments[0].mime, "image/png");
  assert.equal(m.attachments[0].name, "截图 1.png");
  assert(PNG.equals(await readFile(m.attachments[0].path)));
  assert.match(m.text, /有个附件没找到/);

  // Another device cannot attach a file it does not own.
  const stolen = other.message("", { attachments: [{ id, kind: "image", mime: "image/png" }] });
  await eventually(() => other.accepted.has(stolen));
  assert.equal(f.recorder.messages[1].attachments.length, 0);
});

test("出站附件可以按 id 下载", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  const source = join(f.dataDir, "report.pdf");
  await writeFile(source, "synthetic pdf bytes");
  const result = await f.adapter.send({
    key: "doc", conversation: phone.id, text: "", attachments: [{ kind: "file", path: source, mime: "application/pdf", name: "报告.pdf" }],
  });
  assert(result.ok);
  const [attachment] = (phone.durable.get("deliver:doc") ?? assert.fail("Expected phone.durable.get")).attachments as { kind: string; id: string; name: string; size: number }[];
  assert.equal(attachment.kind, "file");
  assert.equal(attachment.name, "报告.pdf");
  assert.equal(attachment.size, 19);
  const response = await fetch(`${phone.base}/pa-app/files/${attachment.id}`, { headers: { authorization: `Bearer ${phone.token}` } });
  assert.equal(await response.text(), "synthetic pdf bytes");
  const missing = await f.adapter.send({
    key: "gone", conversation: phone.id, text: "", attachments: [{ kind: "file", path: join(f.dataDir, "nope"), mime: "application/pdf" }],
  });
  assert.equal(!missing.ok && missing.reason, "unsupported");
});

test("头像：要令牌，没有文件 404，有 PNG 时返回图片并带版本号", async t => {
  const f = await fixture(t);
  await f.adapter.start(f.recorder.sink);
  const phone = await f.online();
  const avatar = `${phone.base}/pa-app/avatar`;
  const auth = { authorization: `Bearer ${phone.token}` };
  assert.equal((await fetch(avatar)).status, 401);
  assert.equal((await fetch(avatar, { headers: auth })).status, 404);
  await writeFile(join(f.dataDir, "avatar.png"), PNG);
  const response = await fetch(avatar, { headers: auth });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  const welcome = await phone.connect();
  assert.match(welcome.agent?.avatarUrl ?? "", /^\/pa-app\/avatar\?v=\d+$/);
});

test("pa-app-pair 打印码和二维码内容，list / revoke 可用", async t => {
  const f = await fixture(t, { config: { pingAfterMs: 500 } });
  await f.adapter.start(f.recorder.sink);
  const cli = join(import.meta.dirname, "..", "bin", "pa-app-pair.ts");
  const host = "https://pa-host.example.ts.net";
  const { stdout } = await run(process.execPath, [cli, "--data-dir", f.dataDir, "--host", host]);
  const code = /配对码：([A-Z0-9]{8})/.exec(stdout)?.[1];
  assert(code, stdout);
  assert(stdout.includes(pairUrl(host, code)));
  assert(stdout.includes("pa-app://pair?host=https%3A%2F%2Fpa-host.example.ts.net&code="));
  assert(stdout.split("\n").length > 10, "应画出终端二维码");
  const phone = f.phone("phone-cli");
  assert.equal((await phone.pair(code)).status, 200);
  await phone.connect();
  const listed = await run(process.execPath, [cli, "--data-dir", f.dataDir, "list"]);
  assert.match(listed.stdout, /phone-cli\s+测试手机\s+android/);
  await run(process.execPath, [cli, "--data-dir", f.dataDir, "revoke", "phone-cli"]);
  await eventually(() => phone.closeCode === 4401, "撤销后连接应被关闭", 6_000);
  await assert.rejects(run(process.execPath, [cli, "--data-dir", f.dataDir, "revoke", "phone-cli"]));
  await assert.rejects(run(process.execPath, [cli, "--data-dir", f.dataDir, "--host", "http://insecure.example"]));
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fakeServer, reply, scratch, send, subscribe, until, update } from "./fake.ts";

function launch(t: TestContext, verb: string, wsUrl: string) {
  const dir = scratch("wecom-cli");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ botId: "cli-fixture", secret: "local-demo-fixture", wsUrl,
    timings: { heartbeatMs: 100, ackTimeoutMs: 180, reconnectBaseMs: 50, streamDeadlineMs: 12_000 } }), { mode: 0o600 });
  const child = spawn(process.execPath, ["bin/pa-wecom.ts", verb, "--data-dir", dir], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", part => { output += part; });
  child.stderr.on("data", part => { output += part; });
  const exit = once(child, "exit");
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  return { child, exit, output: () => output };
}

test("check 区分已连上、凭证、长连接模式、被占用和网络", async t => {
  const fake = await fakeServer(t);
  const checks = [
    { status: 0, message: /机器人订阅成功/ },
    { status: 2, code: 40001, message: /凭证校验失败/ },
    { status: 3, code: 846601, message: /未开启长连接/ },
    { status: 4, kick: true, message: /另一个程序/ },
    { status: 5, drop: true, message: /网络不通/ },
  ];
  for (const item of checks) {
    const from = fake.requests(subscribe).length;
    fake.configure(frame => frame.cmd === subscribe ? { code: item.code, drop: item.drop } : undefined);
    const run = launch(t, "check", fake.wsUrl);
    if (item.kick) {
      await until(() => fake.requests(subscribe).length > from);
      fake.event("disconnected_event");
    }
    assert.equal((await run.exit)[0], item.status, run.output());
    assert.match(run.output(), item.message);
    assert.equal(fake.requests(subscribe).length, from + 1);
  }
});

test("try 试用台绑定首人并演示全部命令，推送等 20 秒，Ctrl-C 正常关闭", { timeout: 30_000 }, async t => {
  const fake = await fakeServer(t);
  const run = launch(t, "try", fake.wsUrl);
  await until(() => run.output().includes("企业微信已连接"));
  const started = Date.now();
  fake.message("demo-push", "推送");
  await until(() => fake.requests(reply).some(f => f.body.stream.content.includes("20 秒后")));
  fake.message("ignored", "不要显示我", { from: { userid: "unbound" } });
  fake.message("demo-echo", "echo");
  await until(() => fake.requests(reply).some(f => f.body.stream.content === "你刚才说：echo"));
  assert.doesNotMatch(run.output(), /不要显示我/);
  fake.message("demo-card", "按钮");
  const card = await until(() => fake.requests(send).find(f => f.body.msgtype === "template_card"));
  fake.event("template_card_event", { task_id: card.body.template_card.task_id, event_key: "yes" });
  await until(() => fake.requests(update).length);
  await until(() => run.output().includes("你点了 yes"));
  fake.message("demo-stream", "流式");
  await until(() => fake.requests(reply).some(f => f.body.stream.finish && f.body.stream.content.endsWith("写出来。")),
    "stream demo", 6_000);
  fake.message("demo-long", "长文");
  await until(() => fake.requests(send).some(f => f.body.markdown?.content.includes("第 260 段。")), "split long message");
  fake.message("demo-image", "图片");
  await until(() => fake.requests(send).some(f => f.body.msgtype === "image"));
  fake.message("demo-file", "文件");
  await until(() => fake.requests(send).some(f => f.body.msgtype === "file"));
  fake.message("demo-slow", "慢");
  await until(() => fake.requests(reply).some(f => !f.body.stream.finish && f.body.stream.content === "正在处理…"));
  await until(() => fake.requests(reply).some(f => f.body.stream.finish && f.body.stream.content === "让你久等了，已经处理好。"),
    "typing demo", 6_000);
  await until(() => fake.requests(send).some(f => f.body.markdown?.content.includes("这是一条主动推送")),
    "20-second push demo", 23_000);
  assert.ok(Date.now() - started >= 19_900);
  run.child.kill("SIGINT");
  assert.equal((await run.exit)[0], 0);
  await until(() => fake.closed);
});

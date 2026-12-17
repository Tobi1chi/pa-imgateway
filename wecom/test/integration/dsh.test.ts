import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fakeServer, reply, scratch, send, subscribe, until, update } from "../fake.ts";

const dsh = resolve(process.env.WECOM_DSH_BIN ?? "dsh-runtime/node_modules/.bin/dsh");
const bundle = "@pa-imgateway/wecom";

function boot(t: TestContext, wsUrl?: string, bus = true) {
  assert.ok(existsSync(dsh), "请先安装 DSH 0.2.2-rc.5，或通过 WECOM_DSH_BIN 指定其入口");
  const dir = scratch("wecom-dsh");
  const home = join(dir, "dsh-home");
  const profile = join(home, "profiles", "wecom-probe");
  const profileScope = join(profile, "node_modules", "@pa-imgateway");
  const eventsFile = join(dir, "events.jsonl");
  mkdirSync(profileScope, { recursive: true });
  symlinkSync(resolve("."), join(profileScope, "wecom"), "dir");
  writeFileSync(join(profile, "package.json"), JSON.stringify({ private: true, type: "module", dsh: { profile: { bundles: [bundle] } } }));
  const plugin = resolve("test/integration/fake-bus.mjs");
  writeFileSync(join(profile, "cordis.patch.yml"), `- insert:\n    - id: fake-channels\n      name: ${JSON.stringify(plugin)}\n`);
  if (wsUrl) {
    const dataDir = join(dir, "pa-imgateway", "wecom");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ botId: "dsh-fixture", secret: "local-fixture", wsUrl,
      timings: { heartbeatMs: 30, ackTimeoutMs: 400, streamDeadlineMs: 2_000 } }), { mode: 0o600 });
  }
  const spawnChild = spawn(process.execPath, [dsh, "--profile", "wecom-probe"], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, TMPDIR: dir, DSH_HOME: home, PA_DATA_DIR: dir, WECOM_TEST_EVENTS: eventsFile,
      XDG_CACHE_HOME: join(dir, "cache"), XDG_CONFIG_HOME: join(dir, "config"),
      ...(!bus && { WECOM_TEST_WITHHOLD_BUS: "1" }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  spawnChild.stdout.on("data", bytes => { output += bytes; });
  spawnChild.stderr.on("data", bytes => { output += bytes; });
  const exit = once(spawnChild, "exit");
  t.after(() => { if (spawnChild.exitCode === null && spawnChild.signalCode === null) spawnChild.kill("SIGKILL"); });
  return {
    output: () => output,
    events() {
      if (!existsSync(eventsFile)) return [];
      return readFileSync(eventsFile, "utf8").split("\n").filter(Boolean)
        .map(line => JSON.parse(line) as { kind: string; detail: { messageIds: string[]; messageId: string; text: string; buttonId: string; key: string; id: string; ok: boolean; status: string; detail: string } });
    },
    async observed(kind: string) {
      try {
        return await until(() => this.events().find(event => event.kind === kind), kind, 8_000);
      } catch (error) {
        throw new Error(`${String(error)}\n${output}`);
      }
    },
    async stop() {
      spawnChild.kill("SIGTERM");
      const [status, signal] = await exit;
      assert.equal(status, 0, `DSH exit ${signal ?? status}\n${output}`);
    },
  };
}

test("DSH 中没有 paImGateway 时插件安静等待", async t => {
  const runtime = boot(t, undefined, false);
  await runtime.observed("bus-withheld");
  await runtime.stop();
  assert.deepEqual(runtime.events().map(event => event.kind), ["bus-withheld"]);
  assert.doesNotMatch(runtime.output(), /配置文件|TypeError/i);
});

test("DSH 加载打包插件，缺配置时报 unavailable 并在卸载时撤销", async t => {
  const runtime = boot(t);
  const result = await runtime.observed("unavailable");
  assert.equal(result.detail.id, "wecom");
  assert.match(result.detail.detail, /config\.json.*企业微信管理后台/);
  assert.ok(!runtime.events().some(event => event.kind === "registered"));
  await runtime.stop();
  assert.ok(runtime.events().some(event => event.kind === "unavailable-canceled"));
});

test("真实 DSH 从 bundle 加载插件，完成收发、点卡片和卸载收尾", async t => {
  const fake = await fakeServer(t);
  const runtime = boot(t, fake.wsUrl);
  assert.equal((await runtime.observed("registered")).detail, "wecom");
  assert.equal((await runtime.observed("state")).detail.status, "connected");
  assert.equal(fake.requests(subscribe).length, 1);
  fake.message("dsh-message", "从 DSH 收到");
  const { detail: inbound } = await runtime.observed("message");
  assert.equal(inbound.id, "wecom:dsh-fixture:dsh-message");
  assert.equal(inbound.text, "从 DSH 收到");
  assert.equal((await runtime.observed("reply")).detail.ok, true);
  assert.equal(fake.requests(reply)[0].body.stream.content, "已收到");
  const { detail: card } = await runtime.observed("card");
  assert.equal(card.ok, true);
  assert.equal(fake.requests(send)[0].body.template_card.task_id, card.messageIds[0]);
  fake.event("template_card_event", { template_card_event: { task_id: card.messageIds[0], event_key: "dsh.yes" } });
  const { detail: action } = await runtime.observed("action");
  assert.equal(action.key, "test-card");
  assert.equal(action.buttonId, "dsh.yes");
  assert.equal(action.messageId, card.messageIds[0]);
  assert.equal((await runtime.observed("edit")).detail.ok, true);
  assert.equal(fake.requests(update)[0].body.template_card.sub_title_text, "选好了");
  fake.message("dsh-stop", "typing-before-stop");
  await until(() => fake.requests(reply).find(frame => frame.body.stream.finish === false));
  await runtime.stop();
  assert.ok(runtime.events().some(event => event.kind === "unregistered"));
  await until(() => fake.closed);
  assert.equal(fake.requests(reply).length, 3);
  assert.equal(fake.requests(reply)[2].body.stream.finish, true);
  assert.equal(fake.requests(reply)[1].body.stream.id, fake.requests(reply)[2].body.stream.id);
});

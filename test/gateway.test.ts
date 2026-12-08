import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createAppAdapter, gatewayBinder, gatewayDirectory, type ChannelAdapter } from "../src/core/index.ts";
import { eventually, fixture } from "./fake.ts";

interface GatewayHost {
  register(a: ChannelAdapter): () => void;
  deliver(d: { key: string; text: string; urgent: boolean }): Promise<{ delivered: boolean; channel?: string; reason?: string }>;
  pairing: { bindings(): Array<{ channel: string; account: string; senderId: string; name?: string }> };
  stop(): Promise<void>;
}
type CreateHost = (options: {
  dataDir: string; main: { followup(m: { id: string; text: string; channel: string }): Promise<void> };
  config?: Record<string, unknown>;
}) => GatewayHost;

const core = new URL("../../gateway/packages/core/src/index.ts", import.meta.url);
const available = await access(core).then(() => true, () => false);

test("和真实网关联调：配对即绑定为主人，消息双向走通", { skip: available ? false : "找不到相邻的 gateway 源码" }, async t => {
  const { createChannelHost } = await import(core.href) as { createChannelHost: CreateHost };
  const f = await fixture(t);
  const followups: Array<{ id: string; text: string; channel: string }> = [];
  const host = createChannelHost({
    dataDir: gatewayDirectory(f.stateDir),
    main: { async followup(m) { followups.push(m); } },
    config: { delivery: { retryBaseMs: 50, retryMaxMs: 200 } },
  });
  const adapter = createAppAdapter({
    stateDir: f.stateDir, webServer: f.server.webServer, config: { ackTimeoutMs: 1_000 },
    binder: gatewayBinder(gatewayDirectory(f.stateDir)),
  });
  const unregister = host.register(adapter);
  try {
    await scenario();
  } finally {
    unregister();
    await adapter.stop();
    await host.stop();
  }

  async function scenario() {
    const phone = f.phone("phone-owner");
    assert.equal((await phone.pair(f.code(), "示例手机")).status, 200);
    assert.deepEqual(host.pairing.bindings(), [{ channel: "app", account: "local", senderId: "phone-owner", name: "示例手机" }]);
    await phone.connect();

    // Proactive delivery reaches a freshly paired phone before it has said anything.
    const notice = await host.deliver({ key: "notice-1", text: "高铁票查到了", urgent: false });
    assert.deepEqual(notice, { delivered: true, channel: "app" });
    assert.equal(phone.durable.get("deliver:notice-1")?.text, "高铁票查到了");

    const clientId = phone.message("帮我订下午那班");
    await eventually(() => phone.accepted.has(clientId));
    await eventually(() => followups.length === 1);
    assert.equal(followups[0].text, "帮我订下午那班");
    assert.equal(followups[0].channel, "app");
    assert(!phone.frames.some(frame => frame.t === "deliver" && /还没绑定/.test(frame.text)), "已配对的手机不应再收到网关配对码");

    // Offline phone: the channel reports reconnecting, the gateway keeps the message queued.
    await phone.disconnect();
    const queued = await host.deliver({ key: "notice-2", text: "离线时的消息", urgent: false });
    assert.equal(queued.delivered, false);
    await phone.connect();
    phone.stayOnline = true;
    await eventually(() => phone.durable.has("deliver:notice-2"), "手机重连后网关应重投", 4_000);
  }
});

test("网关数据库不存在时绑定失败但配对照常", async t => {
  const f = await fixture(t);
  const binder = gatewayBinder(join(f.dataDir, "nowhere"));
  assert.equal(binder.bind({ id: "p", name: "x" }), false);
  assert.equal(binder.unbind("p"), false);
});

import { fail as invariantFailure } from "node:assert/strict";
import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, test, type TestContext } from "node:test";
import type { ChannelAdapter, ChannelSink, InboundAction, InboundMessage, OutboundMessage } from "@pa-imgateway/core";
import type { ConformanceHarness, ConformanceOptions, CreateHarness, FailureKind, FakePlatformDriver } from "./driver.ts";

function observer() {
  const messages: InboundMessage[] = [];
  const accepted: InboundMessage[] = [];
  const actions: InboundAction[] = [];
  const states: string[] = [];
  let rejecting = false;
  const sink: ChannelSink = {
    async message(m) { messages.push(m); if (rejecting) throw new Error("模拟落库失败"); accepted.push(m); },
    async action(a) { actions.push(a); },
    state(s) { states.push(s.status); },
  };
  return { sink, messages, accepted, actions, states, reject(value: boolean) { rejecting = value; } };
}

async function until(check: () => boolean | Promise<boolean>, timeout = 600) {
  const end = Date.now() + timeout;
  while (!await check()) {
    assert(Date.now() < end, "未在限定时间内观察到适配器行为");
    await delay(10);
  }
}

const faults: FailureKind[] = ["window-closed", "rate-limited", "auth", "network", "unsupported", "unknown", "timeout"];
const sample = (text = "你好", key = "sample"): OutboundMessage => ({ key, conversation: "dm", text });
type Observer = ReturnType<typeof observer>;
type Case = (a: ChannelAdapter & Required<Pick<ChannelAdapter, "edit">>, p: Required<FakePlatformDriver>, o: Observer, h: ConformanceHarness) => Promise<void>;
type Support = (a: ChannelAdapter, p: FakePlatformDriver) => string | false;
const need = (...names: Array<keyof FakePlatformDriver>): Support => (_a, p) =>
  names.some(name => typeof p[name] !== "function") ? `假平台没有提供 ${names.join(" / ")}` : false;

export function defineConformance(name: string, create: CreateHarness, opts: ConformanceOptions = {}) {
  const timeout = opts.timeoutMs ?? 4000;
  const wait = (check: () => boolean | Promise<boolean>) => until(check, Math.max(100, timeout * 0.75));
  const check = (label: string, supports: Support, run: Case) => {
    test(label, { timeout }, async (t: TestContext) => {
      const dataDir = await mkdtemp(join(tmpdir(), "pa-imgateway-conformance-"));
      const harness = await create({ t, dataDir });
      t.after(() => harness.stop());
      const { adapter, platform } = harness;
      const reason = supports(adapter, platform);
      if (reason) { t.skip(reason); return; }
      const seen = observer();
      await adapter.start(seen.sink);
      await wait(() => seen.states.at(-1) === "connected");
      await run(adapter as Parameters<Case>[0], platform as Parameters<Case>[1], seen, harness);
    });
  };
  describe(name, () => {
    check("start 后报告 connected", () => false, async () => {});
    check("文本入站字段和 id 在重复投递时稳定", need("injectText", "redeliver"), async (a, p, o) => {
      const id = await p.injectText("一条消息", { senderId: "alice", senderName: "Alice" });
      await wait(() => o.messages.length === 1);
      const m = o.messages[0];
      assert.equal(m.id, id);
      assert.equal(m.channel, a.id);
      assert(m.account && id.startsWith(`${a.id}:${m.account}:`) && id.length > a.id.length + m.account.length + 2);
      assert(m.conversation && Number.isFinite(Date.parse(m.at)));
      assert.equal(m.sender.id, "alice");
      assert.equal(m.text, "一条消息");
      assert.equal(m.isGroup, false);
      assert.deepEqual(m.attachments, []);
      await p.redeliver(id);
      // Adapters may suppress a platform duplicate they have already acknowledged.
      assert(o.messages.every(message => message.id === id));
    });
    if (opts.ack === "durable-spool") {
      check("持久队列先确认平台，sink 拒绝后自行重试且只成功一次", need("injectText", "acks"), async (_a, p, o) => {
        o.reject(true);
        const id = await p.injectText("先落适配器队列");
        await wait(async () => (await p.acks()).includes(id) && o.messages.some(m => m.id === id));
        assert.equal(o.accepted.length, 0);
        o.reject(false);
        await wait(() => o.accepted.some(m => m.id === id));
        await delay(30);
        assert.deepEqual(o.accepted.map(m => m.id), [id]);
      });
      check("重启后持久队列恢复，平台不重投且只成功一次", need("injectText", "acks"), async (a, p, o, h) => {
        o.reject(true);
        const id = await p.injectText("重启后重投");
        await wait(async () => (await p.acks()).includes(id) && o.messages.some(m => m.id === id));
        assert.equal(o.accepted.length, 0);
        await a.stop();
        const fresh = await h.restart();
        const after = observer();
        await fresh.start(after.sink);
        await wait(() => after.accepted.some(m => m.id === id));
        await delay(30);
        await fresh.stop();
        const next = await h.restart();
        const third = observer();
        await next.start(third.sink);
        await wait(() => third.states.at(-1) === "connected");
        await delay(30);
        assert.deepEqual(after.accepted.map(m => m.id), [id]);
        assert.deepEqual(third.accepted, []);
      });
    } else {
      check("sink 拒绝时保留未确认消息并允许重投", need("injectText", "redeliver", "acks"), async (_a, p, o) => {
        o.reject(true);
        const id = await p.injectText("先拒绝");
        await wait(() => o.messages.length >= 1);
        assert(!(await p.acks()).includes(id));
        o.reject(false);
        await p.redeliver(id);
        await wait(async () => (await p.acks()).includes(id));
        assert(o.messages.filter(m => m.id === id).length >= 2);
      });
      check("重启后未确认消息会再来，id 不变", need("injectText", "acks"), async (a, p, o, h) => {
        o.reject(true);
        const id = await p.injectText("重启前");
        await wait(() => o.messages.some(m => m.id === id));
        assert(!(await p.acks()).includes(id));
        await a.stop();
        const fresh = await h.restart();
        const after = observer();
        await fresh.start(after.sink);
        await wait(() => after.messages.some(m => m.id === id));
        await wait(async () => (await p.acks()).includes(id));
      });
    }
    const incoming = [
      ["image", "injectImage", /^image\//],
      ["voice", "injectVoice", /^audio\//],
      ["file", "injectFile", /^[a-z]+\/[^\s/]+$/i],
    ] as const;
    for (const [kind, inject, mime] of incoming) {
      check(`入站 ${kind} 有文件和 MIME`, (a, p) => !a.capabilities.inbound.includes(kind)
        ? `适配器不接收 ${kind}` : need(inject)(a, p), async (_a, p, o) => {
        const id = await p[inject]();
        await wait(() => o.messages.some(m => m.id === id));
        const message = o.messages.find(m => m.id === id) ?? invariantFailure("Expected o.messages.find");
        assert.equal(message.text, "");
        const attachment = message.attachments.find(a => a.kind === kind);
        assert(attachment);
        assert.match(attachment.mime, mime);
        assert((await stat(attachment.path)).isFile());
      });
    }
    check("群消息带会话和 @ 标志", need("injectGroupText"), async (_a, p, o) => {
      const id = await p.injectGroupText("群里说过", { mentionedBot: true });
      await wait(() => o.messages.some(m => m.id === id));
      const m = o.messages.find(m => m.id === id) ?? invariantFailure("Expected o.messages.find");
      assert(m.conversation);
      assert.equal(m.isGroup, true);
      assert.equal(m.mentionedBot, true);
    });
    check("能发文本与 Markdown", need("sent"), async (a, p) => {
      assert((await a.send(sample("第一行\n第二行"))).ok);
      assert((await a.send(sample("**粗体** 和 `代码`", "md"))).ok);
      const sent = await p.sent();
      assert(sent.some(x => x.message.text.includes("第一行") && x.message.text.includes("第二行")));
      assert(sent.some(x => x.message.text.includes("粗体") && x.message.text.includes("代码")));
    });
    check("长消息拆分后内容完整、顺序正确、每条在限额内", need("sent"), async (a, p) => {
      const max = a.capabilities.maxTextLength;
      const text = "0123456789".repeat(Math.ceil((2 * max + 3) / 10));
      const result = await a.send(sample(text));
      assert(result.ok && result.messageIds.length > 1);
      const sent = (await p.sent()).filter(item => result.messageIds.includes(item.messageId));
      assert.deepEqual(sent.map(item => item.messageId), result.messageIds);
      assert(sent.every(item => item.message.text.length <= max));
      assert.equal(sent.map(item => item.message.text).join(""), text);
    });
    check("按钮或数字回复可还原原始按钮 id", (a, p) => a.capabilities.buttons
      ? need("clickButton")(a, p) : need("replyNumber")(a, p), async (a, p, o) => {
      const result = await a.send({ ...sample(), buttons: [{ id: "yes", label: "可以" }, { id: "no", label: "先别" }] });
      assert(result.ok && result.messageIds.length);
      if (a.capabilities.buttons) await p.clickButton(result.messageIds[0], "no");
      else await p.replyNumber(result.messageIds[0], 2);
      await wait(() => o.actions.length === 1);
      assert.equal(o.actions[0].buttonId, "no");
      assert.equal(o.actions[0].messageId, result.messageIds[0]);
      assert.equal(o.actions[0].channel, a.id);
      assert(o.actions[0].senderId && o.actions[0].id && o.actions[0].account);
    });
    check("edit 修改原平台消息", (a, p) => !a.capabilities.edit || !a.edit ? "适配器不支持 edit" : need("edits")(a, p), async (a, p) => {
      const original = await a.send(sample());
      assert(original.ok);
      const id = original.messageIds[0];
      assert((await a.edit("dm", id, sample("改过了", "edit"))).ok);
      assert((await p.edits()).some(item => item.messageId === id && item.message.text === "改过了"));
    });
    check("partial send、partial edit、定稿 edit 用同一条平台消息", (a, p) =>
      !a.capabilities.edit || !a.edit ? "适配器不支持 edit" : need("sent", "edits")(a, p), async (a, p) => {
      const first = await a.send({ ...sample("刚开始"), partial: true });
      assert(first.ok && first.messageIds.length === 1);
      const id = first.messageIds[0];
      assert((await a.edit("dm", id, { ...sample("继续写", "partial-edit"), partial: true })).ok);
      assert((await a.edit("dm", id, sample("写完了", "final-edit"))).ok);
      const sent = (await p.sent()).find(item => item.messageId === id);
      const edited = (await p.edits()).filter(item => item.messageId === id);
      assert.equal(sent?.message.text, "刚开始");
      assert.deepEqual(edited.map(item => item.message.text), ["继续写", "写完了"]);
      if (a.capabilities.editNeedsPartial) {
        assert.equal(sent?.message.partial, true);
        assert.equal(edited[0].message.partial, true);
      }
      assert.notEqual(edited[1].message.partial, true);
    });
    check("纯图片出站保留空 text", (a, p) => !a.capabilities.inbound.includes("image") || !a.capabilities.outbound.includes("image")
      ? "适配器未同时支持接收和发送图片" : need("injectImage", "sent")(a, p), async (a, p, o) => {
      const id = await p.injectImage();
      await wait(() => o.messages.some(m => m.id === id));
      const attachments = (o.messages.find(m => m.id === id) ?? invariantFailure("Expected o.messages.find")).attachments;
      const result = await a.send({ ...sample("", "media-only"), attachments });
      assert(result.ok);
      const sent = (await p.sent()).filter(item => result.messageIds.includes(item.messageId));
      assert(sent.some(item => item.message.attachments?.some(attachment => attachment.kind === "image")));
      assert(sent.every(item => item.message.text === ""));
    });
    for (const fault of faults) {
      check(`失败映射 ${fault}`, (a, p) => opts.failures && !opts.failures.includes(fault)
        ? "假平台未模拟该故障" : need("failNext")(a, p), async (a, p) => {
        await p.failNext(fault);
        const result = await a.send(sample());
        assert(!result.ok);
        assert.equal(result.reason, fault === "timeout" ? "unknown" : fault);
        if (fault === "rate-limited") assert(result.retryAfterMs !== undefined && result.retryAfterMs > 0);
      });
    }
    check("idempotentSend 同 key 只发一次", (a, p) => a.capabilities.idempotentSend
      ? need("sent")(a, p) : "适配器未声明 idempotentSend", async (a, p) => {
      const first = await a.send(sample());
      const repeated = await a.send(sample());
      assert(first.ok && repeated.ok);
      assert.equal((await p.sent()).length, first.messageIds.length);
    });
    check("断线报告 reconnecting，重连后补投", need("disconnect", "reconnect", "injectText"), async (_a, p, o) => {
      await p.disconnect();
      await wait(() => o.states.includes("reconnecting"));
      const id = await p.injectText("断线期间");
      await p.reconnect();
      await wait(() => o.states.at(-1) === "connected" && o.messages.some(m => m.id === id));
    });
    check("stop 后连接关闭，也没有新的回调", need("injectText"), async (a, p, o) => {
      await a.stop();
      if (p.connections) assert.equal(await p.connections(), 0);
      if (p.timers) assert.equal(await p.timers(), 0);
      const before = [o.messages.length, o.actions.length, o.states.length];
      await p.injectText("停止后");
      await p.reconnect?.();
      await delay(25);
      assert.deepEqual([o.messages.length, o.actions.length, o.states.length], before);
    });
    check("并发 send 回执与内容各自对应", need("sent"), async (a, p) => {
      const inputs = Array.from({ length: 6 }, (_, i) => ({ ...sample(`内容 ${i}`, `parallel:${i}`), conversation: `dm-${i}` }));
      const results = await Promise.all(inputs.map(m => a.send(m)));
      const sent = await p.sent();
      assert.equal(sent.length, inputs.length);
      for (const [i, result] of results.entries()) {
        assert(result.ok && result.messageIds.length === 1);
        const published = sent.find(item => item.messageId === result.messageIds[0]);
        assert.equal(published?.message.text, inputs[i].text);
        assert.equal(published?.message.conversation, inputs[i].conversation);
      }
    });
  });
}

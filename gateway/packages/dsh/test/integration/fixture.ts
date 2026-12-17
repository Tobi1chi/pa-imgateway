import { fail as invariantFailure } from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import type { Context } from "@deepseek-ai/cordis";
import { createUserMessage, type MessageId } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-user-approval";
import type { ApprovalOutcome, InboundAction, PaAgentmsg, UserDelivery, UserMessage, UserRecipient } from "../../../core/src/index.ts";
import { FakeAdapter, FakePlatform, type FailureKind, type SentItem } from "../../../conformance/src/index.ts";
import type {} from "../../src/plugin.ts";

export const name = "pa-imgateway-fixture";
export const inject = ["paImGateway", "tools", "agents", "agentDefaultModel"];

export async function apply(ctx: Context) {
  const loaderGate = Promise.withResolvers<void>();
  const mainId = SessionId("pa-main");
  const platformDir = join((process.env.PA_DATA_DIR ?? invariantFailure("Expected process.env.PA_DATA_DIR")), "fixture");
  mkdirSync(platformDir, { recursive: true });
  // The platform survives a DSH restart and keeps assigning fresh message IDs.
  const counter = join(platformDir, "epoch");
  const epoch = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
  writeFileSync(counter, String(epoch + 1));
  const platform = new FakePlatform(platformDir, "feishu", epoch * 1_000_000);
  const adapter = new FakeAdapter(platform, { idempotentSend: process.env.PA_FIXTURE_NON_IDEMPOTENT !== "1" });
  const history = join(platform.directory, "approval-receipts.jsonl");
  const oldMessages = existsSync(history) ? readFileSync(history, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
    id: string; conversation: string;
  }) : [];
  const restoredEdits: SentItem[] = [];
  const send = adapter.send.bind(adapter);
  adapter.send = async message => {
    const result = await send(message);
    if (result.ok && message.presentation?.kind === "approval" && message.buttons?.length) {
      for (const id of result.messageIds) appendFileSync(history, JSON.stringify({ id, conversation: message.conversation }) + "\n");
    }
    return result;
  };
  const edit = adapter.edit.bind(adapter);
  adapter.edit = async (conversation, id, message) => {
    if (!oldMessages.some(previous => previous.id === id && previous.conversation === conversation)) return edit(conversation, id, message);
    restoredEdits.push({ messageId: id, message });
    return { ok: true, messageIds: [id] };
  };
  const unregister = ctx.paImGateway.register(adapter);
  let recipient: UserRecipient | undefined;
  let drop: (() => void) | undefined;
  let registrations = 0;
  let cancellations = 0;
  let executions = 0;
  let pendingWeb: ((outcome: ApprovalOutcome) => void) | undefined;
  let answerOnWeb = false;
  const received: UserMessage[] = [];
  const actions: InboundAction[] = [];
  const decisions: ApprovalOutcome[] = [];
  const assistantEvents: string[] = [];
  const turnEnds: { turn: number; kind: string; code?: string }[] = [];
  const reminders: { text: string; replyTo?: string; web?: boolean }[] = [];
  const toolResults: { text: string; isError?: boolean }[] = [];
  const imCalls: Parameters<NonNullable<PaAgentmsg["imSend"]>>[0][] = [];
  let turns = 0;

  ctx.tools.register(defineTool({
    name: "fixture_send",
    description: "Synthetic integration fixture",
    parameters: { recipient: { type: "string", required: true }, apiKey: { type: "string", required: true } },
    output: { schema: { type: "string" }, render: (_a, result) => [{ type: "text", text: result }] },
    async execute() { executions++; return "done"; },
  }));
  ctx.tools.register(defineTool({
    name: "fixture_check",
    description: "Synthetic integration check",
    parameters: { fail: { type: "boolean", required: true } },
    output: { schema: { type: "string" }, render: (_a, text) => [{ type: "text", text }] },
    async execute({ fail }) {
      if (fail) throw new Error("检查失败");
      return "检查完成";
    },
  }));
  ctx.on("tools/pre-execute", async (execution, next) => execution.name === "fixture_send"
    ? { kind: "ask", reason: "Tool fixture_send requires approval.",
      displayReason: { en: "Send a test message", "zh-CN": "发一条测试消息" } } : next());
  ctx.on("approval/request", async (_request, next) => {
    if (!answerOnWeb) return next();
    const { promise, resolve } = Promise.withResolvers<ApprovalOutcome>();
    pendingWeb = resolve;
    return promise;
  });
  ctx.on("session/event", (session, event) => {
    if (session.id === mainId && event.type === "turn/start") turns++;
    if (session.id === mainId && event.type === "agent/inbox/spliced") {
      for (const { source, content } of event.data.inserted) {
        if (source.kind === "pa-imgateway") reminders.push({ replyTo: source.replyTo, web: source.web,
          text: content.flatMap(block => block.type === "text" ? [block.text] : []).join("") });
      }
    }
    if (session.id === mainId && event.type === "turn/end") {
      const { reason, turn } = event.data;
      turnEnds.push({ turn, kind: reason.kind, ...(reason.kind === "error" ? { code: reason.error.code } : {}) });
    }
    if (event.type === "approval/decided") decisions.push(event.data.outcome);
    if (session.id === mainId && event.type === "assistant/message") {
      assistantEvents.push(event.data.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""));
    }
    if (session.id === mainId && event.type === "tool/result") {
      const { content, isError } = event.data.message;
      toolResults.push({ text: content.flatMap(block => block.type === "text" ? [block.text] : []).join(""), isError });
    }
  });

  const followup = (text: string, source: {
    kind: "user" | "pa-agentmsg"; rpcId?: string; replyTo?: string; paMessage?: Pick<UserMessage, "id" | "channel" | "conversation">;
  }, steer = false, id?: MessageId) => {
    const agent = ctx.agents.get(mainId);
    if (!agent) throw new Error("主会话还没启动");
    const input = createUserMessage({ source: source as { kind: "user" }, content: [{ type: "text", text }] });
    const message = id ? { ...input, id } : input;
    if (steer) agent.steer(message);
    else agent.followup(message);
  };

  async function command(name: string, data: unknown): Promise<unknown> {
    switch (name) {
      case "say": return platform.injectText(String(data));
      case "say-in": {
        const { text, conversation, group } = data as { text: string; conversation: string; group?: boolean };
        return group ? platform.injectGroupText(text, { conversation, mentionedBot: true }) : platform.injectText(text, { conversation });
      }
      case "finish-loader": loaderGate.resolve(); return;
      case "image": return platform.injectImage();
      case "sent": return platform.sent();
      case "edits": return [...restoredEdits, ...platform.edits()];
      case "stats":
        await new Promise<void>(resolve => setImmediate(resolve));
        return { received, actions, decisions, executions, assistantEvents, turnEnds, registrations, cancellations,
          live: !!ctx.agents.get(mainId), webPending: !!pendingWeb, turns, toolResults, imCalls, reminders, typings: platform.typings,
          recipient: recipient && { id: recipient.id, priority: recipient.priority } };
      case "click": {
        const { id, button } = data as { id: string; button: string };
        return platform.clickButton(id, button);
      }
      case "web-mode": answerOnWeb = Boolean(data); return;
      case "web-answer": pendingWeb?.(data as ApprovalOutcome); pendingWeb = undefined; return;
      case "subagent": {
        const id = SessionId("fixture-child");
        const { agent } = await ctx.agents.create({
          sessionId: id, meta: { cwd: join((process.env.PA_DATA_DIR ?? invariantFailure("Expected process.env.PA_DATA_DIR")), "workspace"), parentSession: mainId, origin: "subagent", delegationDepth: 1 },
          agentOptions: ctx.agentDefaultModel.currentSelection(),
          setup(agentCtx) { installModelSelection(agentCtx); },
        });
        agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "ask-child" }] }));
        return;
      }
      case "web-say": return followup(String(data), { kind: "user", rpcId: "fixture-web-rpc" });
      case "web-steer": return followup(String(data), { kind: "user", rpcId: "fixture-web-rpc" }, true);
      case "voice-say": return followup(String(data), { kind: "user" }, false, "pa-voice:fixture" as MessageId);
      case "explicit-say": {
        const { text, ...paMessage } = data as { text: string; id: string; channel: string; conversation: string };
        return followup(text, { kind: "user", paMessage }, true);
      }
      case "fail-next": return platform.failNext(data as FailureKind);
      case "disconnect": return platform.disconnect();
      case "reconnect": return platform.reconnect();
      case "deliver": return ctx.paImGateway.deliver(data as UserDelivery);
      case "service-deliver": {
        if (!recipient) throw new Error("recipient 缺失");
        return recipient.deliver(data as UserDelivery);
      }
      case "agentmsg": {
        drop?.();
        drop = undefined;
        if (!data) return;
        const steer = (replyTo: string, text: string) => followup(text, { kind: "pa-agentmsg", replyTo }, true);
        const accept = async () => ({ accepted: true, duplicate: false });
        const service: PaAgentmsg = {
          publish: accept,
          async userAction(action) {
            actions.push(action);
            if (data === "steer" || data === "im-send") steer(action.id, `按钮 ${action.buttonId}`);
            return accept();
          },
          async userMessage(message) {
            received.push(message);
            if (data === "steer" || data === "im-send") steer(message.id, message.text);
            return accept();
          },
          setUserRecipient(value) {
            registrations++;
            recipient = value;
            return () => { cancellations++; recipient = undefined; };
          },
          imSend: data === "im-send" ? async message => {
            imCalls.push(message);
            if (message.text === "总线拒绝") return { error: "话题已关闭" };
            if (message.text === "总线抛错") throw new Error("假总线异常");
            if (message.text === "总线先记过") return { key: "bus:preexisting", duplicate: true };
            return { key: "bus:record", buttons: [{ id: "bus-yes", label: "总线确认" }], topic: "bus-topic",
              duplicate: message.text === "再送同键" };
          } : undefined,
        };
        drop = ctx.provide("paAgentmsg", service);
        return;
      }
      default: throw new Error("未知测试命令");
    }
  }

  const listener = (msg: { id: number; name: string; data: unknown }) => {
    if (typeof msg.name !== "string") return;
    void command(msg.name, msg.data).then(
      value => process.send?.({ id: msg.id, value }),
      (error: Error) => process.send?.({ id: msg.id, failure: error.message }),
    );
  };
  process.on("message", listener);
  process.send?.({ ready: true });
  ctx.effect(() => () => {
    process.off("message", listener);
    drop?.();
    unregister();
    loaderGate.resolve();
  });
  if (process.env.PA_FIXTURE_HOLD_LOADER === "1") await loaderGate.promise;
}

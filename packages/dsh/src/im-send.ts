import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-working-directory";
import type { Attachment, ChannelHost } from "@pa-imgateway/core";
import type { Source } from "./main.ts";

const { lookup } = createRequire(import.meta.url)("mime-types") as { lookup(path: string): string | false };
const imageMimes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const successSuffix = "。没别的事就直接结束，不用再写正文";
const reminderText = "上一轮的正文用户没看到。要让用户看到，就用 im_send 发一遍；不用让用户知道就直接结束，什么也不写。";

interface PaVoice {
  callUser(key: string, reason: string, tone?: "urgent" | "gentle", checkIn?: { opener?: string; questions?: string[] }): Promise<boolean>;
  synthesizeNote(text: string, signal?: AbortSignal): Promise<Attachment>;
}

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "pa-imgateway": { kind: "pa-imgateway"; form: "notice"; summary: string; replyTo?: string; web?: boolean };
  }
}

async function imOperation<T>(run: () => T | Promise<T>): Promise<T> {
  try { return await run(); }
  catch { throw new Error("失败：无法记录或发送 IM 消息"); }
}

export function installImSend(ctx: Context, id: SessionId, host: ChannelHost) {
  const logger = ctx.logger;
  let disposed = false;
  let turn: { number: number; replyTo?: string; web?: boolean; calls: Map<string, string>; lastSuccessfulTool?: string;
    hasUser?: boolean; voice?: boolean; reminder?: boolean; sent?: boolean; sentTexts?: Set<string>; hasText?: boolean;
    route?: string; stopTyping?: () => void } | undefined;
  ctx.on("session/event", (session, event) => {
    if (session.id !== id) return;
    if (event.type === "turn/start") {
      turn?.stopTyping?.();
      turn = { number: event.data.turn, calls: new Map() };
    } else if (turn && event.type === "user/message") {
      if (event.data.source.kind === "pa-imgateway") {
        if (!turn.hasUser) {
          const { replyTo, web } = event.data.source;
          Object.assign(turn, { replyTo, web, reminder: true });
        }
        return;
      }
      const source = event.data.source as Source & { replyTo?: string };
      const replyTo = source.paMessage?.id ?? (source.kind === "pa-agentmsg" ? source.replyTo : undefined);
      if (source.paMessage || source.kind === "user" || replyTo) {
        turn.hasUser = true;
        turn.voice = source.paMessage?.channel === "voice" || event.data.id.startsWith("pa-voice:");
        turn.reminder = turn.sent = turn.hasText = false;
        turn.sentTexts = undefined;
      }
      if (replyTo) {
        turn.replyTo = replyTo;
        turn.web = false;
        turn.calls.clear();
        turn.lastSuccessfulTool = undefined;
      } else if (source.kind === "user" && !source.paMessage) turn.web = true;
      if (source.paMessage) {
        const { id, channel, conversation } = source.paMessage;
        const route = `${channel}:${conversation}`;
        if (turn.route !== route) {
          turn.stopTyping?.();
          turn.stopTyping = host.startTyping(id);
          turn.route = route;
        }
      }
    } else if (turn && event.type === "assistant/message") {
      turn.hasText = event.data.message.content.some(block => block.type === "text" && block.text.trim());
    } else if (turn && event.type === "tool/call") {
      turn.calls.set(event.data.callId, event.data.name);
    } else if (turn && event.type === "tool/result") {
      const { toolCallId: callId, isError } = event.data.message;
      const name = turn.calls.get(callId);
      turn.calls.delete(callId);
      if (!isError && name !== undefined) {
        turn.lastSuccessfulTool = name;
        if (name === "im_send") turn.sent = true;
      }
    } else if (turn && event.type === "turn/end") {
      const { number, replyTo, web, lastSuccessfulTool, stopTyping, reminder, sent, hasText, voice } = turn;
      turn = undefined;
      stopTyping?.();
      const { reason } = event.data;
      if (reason.kind === "completed" && !sent && hasText && !voice && !reminder) {
        // Let DSH finish publishing turn/end and settle the current driver before followup.
        setImmediate(() => {
          if (disposed) return;
          try {
            ctx.agents.get(id)?.followup(createUserMessage({
              source: { kind: "pa-imgateway", form: "notice", summary: "上一轮的正文用户没看到。",
                ...(replyTo === undefined ? {} : { replyTo }), ...(web === undefined ? {} : { web }) },
              content: [{ type: "text", text: reminderText }],
            }));
          } catch {
            logger.debug("漏发提醒未加入会话");
          }
        });
      }
      if (replyTo && ["error", "blocked", "interrupted", "aborted"].includes(reason.kind)
        && !((lastSuccessfulTool === "im_send" || reminder) && reason.kind === "error" && reason.error.code === "EMPTY_RESPONSE")) {
        void host.reportTurnFailure(`im-failure:${id}:${number}`, replyTo).catch(() => ctx.logger.warn("通道失败提示暂未保存"));
      }
    }
  });
  ctx.effect(() => () => {
    disposed = true;
    turn?.stopTyping?.();
  });

  ctx.tools.register(defineTool({
    name: "im_send",
    description: "要让用户看到，就用这个工具。你的正文用户看不到。一轮可以调用多次，收到结果后不用重复发。",
    parameters: {
      text: { type: "string", required: true, description: "回复正文" },
      options: { type: "array", items: { type: "string" }, description: "可点选的回答" },
      files: { type: "array", items: { type: "string" }, description: "本机文件，相对路径以会话工作目录为准" },
      topic: { type: "string", description: "所属话题" },
      to: { type: "string", description: "通道或会话 ID。留空回用户最后说话的地方，本轮无来信就发最近用过的 IM 私聊" },
      voice: { type: "string", description: "想用语音聊时填写口语正文。用户用语音说话时可以用，平时也可以自然地选用。text 保留可读内容。" },
      call: { type: "boolean", description: "想和用户实时聊两句时设为 true，给已配对的 PA 手机发以来电。text 写简短的来电缘由。" },
      urgent_call: { type: "boolean", description: "只有这件事需要主人马上决定时才设为 true，手机显示急事来电。" },
      opener: { type: "string", description: "想你来电的简短开场白，默认是在干嘛呢。" },
      questions: { type: "array", items: { type: "string" }, description: "想你来电里最多两句轻松的问话。" },
    },
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    async execute(args, { agent, callId, signal }) {
      if (!agent || !turn) throw new Error("失败：主会话当前没有活动轮次");
      const { number, replyTo, web } = turn;
      const text = args.text.trim();
      if (!text) throw new Error("失败：正文不能为空");
      const to = args.to?.trim();
      // The same text to the same place twice in a row is a model slip.
      const sameText = JSON.stringify([to ?? "", text, args.files ?? [], args.voice ?? "", args.call ?? false]);
      if (turn.sentTexts?.has(sameText)) return "刚发过同样的话" + successSuffix;
      const current = turn;
      const remember = () => { (current.sentTexts ??= new Set()).add(sameText); };
      const voice = ctx.get("paVoice") as PaVoice | undefined;
      const keyForCall = `im:${id}:${number}:${callId}`;
      if (args.call && voice?.callUser && await imOperation(() => voice.callUser(keyForCall, text, args.urgent_call ? "urgent" : "gentle", {
        opener: args.opener, questions: args.questions,
      }))) {
        remember();
        return "已向手机发起来电，等待用户接听" + successSuffix;
      }
      const route = !to && web ? { web: true } : await imOperation(() => host.resolveImRoute(to, replyTo));
      if ("error" in route) throw new Error(`失败：${route.error}`);
      const attachments: Attachment[] = [];
      if (!("web" in route) && args.voice?.trim() && voice?.synthesizeNote) {
        try {
          attachments.push(await voice.synthesizeNote(args.voice, signal));
        } catch {
          signal?.throwIfAborted();
          logger.info("语音消息合成失败，继续发送文字。");
        }
      }
      if (args.files?.length) {
        const cwd = await imOperation(() => ctx.workingDirectory.ensure(agent, signal));
        for (const file of args.files) {
          const path = resolve(cwd, file);
          if (!(await stat(path).catch(() => undefined))?.isFile()) throw new Error(`失败：${file} 不存在或不是普通文件`);
          const mime = lookup(path) || "application/octet-stream";
          attachments.push({ path, mime, kind: imageMimes.has(mime) ? "image" : "file", name: basename(path) });
        }
      }
      const service = ctx.get("paAgentmsg");
      const imSend = service?.imSend;
      const delivery = imSend ? await imOperation(() => imSend.call(service, { session: id, text, options: args.options, topic: args.topic })) : undefined;
      if (delivery && "error" in delivery) throw new Error(delivery.error);
      if ("web" in route) {
        remember();
        return "已显示在网页" + successSuffix;
      }
      const { key, buttons, topic } = delivery ?? {
        key: `im:${id}:${number}:${callId}`, topic: args.topic,
        buttons: args.options?.map((label, index) => ({ id: String(index + 1), label })),
      };
      const result = await imOperation(() => host.sendReply({ ...route, key, text, buttons, topic, attachments }));
      if (result.delivered || result.reason === "queued" || result.reason === "uncertain") remember();
      if (result.delivered) return `已送达（${result.channel}）` + successSuffix;
      if (result.reason === "queued") return "排队中，会自动补发，不用重发" + successSuffix;
      if (result.reason === "uncertain") return "发送结果不明，别重发" + successSuffix;
      throw new Error(result.reason === "stopped" ? "失败：通道网关已停止" : "失败：通道不支持这条消息");
    },
  }), { when: ({ agent }) => agent.session.id === id });
}

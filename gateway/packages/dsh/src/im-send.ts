import {channel} from "node:diagnostics_channel";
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
import { mainAuthority } from "./voice-call.ts";

const { lookup } = createRequire(import.meta.url)("mime-types") as { lookup(path: string): string | false };
const imageMimes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const reminderText = '回执缺失，上一轮文字仅在内部。发送文字请调用工具 im_send({"text":"…"})。';
const progressReminder = '刚才只发了进度，结果还没告诉用户。请用 im_send({"text":"…"}) 发送结果。后台任务还没完成就直接结束本轮。';

interface PaVoice {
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

function isProgress(args: string) {
  try { return (JSON.parse(args) as { progress?: unknown }).progress === true; }
  catch { return false; }
}

/** Only an answer clears the debt a progress note leaves behind. */
function recordSent(turn: { sent?: boolean; progressed?: boolean }, progress?: boolean) {
  if (progress) turn.progressed = true;
  else Object.assign(turn, { sent: true, progressed: false });
}

export function installImSend(ctx: Context, id: SessionId, host: ChannelHost) {
  const logger = ctx.logger;
  let disposed = false;
  type Turn = { number: number; replyTo?: string; web?: boolean; calls: Map<string, { name: string; progress: boolean }>; lastSuccessfulTool?: string;
    hasUser?: boolean; voice?: boolean; relay?: boolean; reminder?: boolean; delegated?: boolean;
    sent?: boolean; progressed?: boolean; sentTexts?: Set<string>; pending?: Set<string>; hasText?: boolean;
    route?: string; stopTyping?: () => void };
  let turn: Turn | undefined;
  const branchTurns = new WeakMap<object, Turn>();
  function typing(source: Source) {
    if (!turn || !source.paMessage || source.paMessage.channel === "voice") return;
    const { id: messageId, channel: via, conversation } = source.paMessage;
    const route = `${via}:${conversation}`;
    if (turn.route === route) return;
    turn.stopTyping?.();
    turn.stopTyping = host.startTyping(messageId);
    turn.route = route;
    channel("pa.trace").publish({ action: "im.typing", status: "requested", sessionId: id, turn: turn.number });
  }
  // The inbox has been claimed but user/message is only committed after recall.
  ctx.on("agent/pre-step", (payload, next) => {
    if (payload.agent.session.id === id && !payload.signal.aborted) {
      for (const message of payload.messages) typing(message.source as Source);
    }
    return next();
  }, { prepend: true });
  ctx.on("session/event", (session, event) => {
    if (session.id !== id) {
      if (event.type === "turn/start") branchTurns.set(session, { number: event.data.turn, calls: new Map() });
      if (event.type === "turn/end") branchTurns.delete(session);
      return;
    }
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
      const source = event.data.source as Source & { replyTo?: string; heartbeat?: boolean };
      if (source.kind === "pa-agentmsg" && source.heartbeat && !turn.hasUser) turn.reminder = true;
      const replyTo = source.paMessage?.id ?? (source.kind === "pa-agentmsg" ? source.replyTo : undefined);
      if (source.paMessage || source.kind === "user" || replyTo) {
        turn.hasUser = true;
        turn.voice = source.paMessage?.channel === "voice" || event.data.id.startsWith("pa-voice:");
        turn.relay = source.paMessage
          ? source.paMessage.channel === "voice" && source.paMessage.id.startsWith("pa-voice:")
          : event.data.id.startsWith("pa-voice:");
        turn.reminder = turn.sent = turn.hasText = turn.delegated = false;
        turn.sentTexts = undefined;
        turn.pending = undefined;
      }
      if (replyTo) {
        turn.replyTo = replyTo;
        turn.web = false;
        turn.calls.clear();
        turn.lastSuccessfulTool = undefined;
      } else if (source.kind === "user" && !source.paMessage) turn.web = true;
      typing(source);
    } else if (turn && event.type === "assistant/message") {
      turn.hasText = event.data.message.content.some(block => block.type === "text" && block.text.trim());
    } else if (turn && event.type === "tool/call") {
      const { callId, name, arguments: args } = event.data;
      turn.calls.set(callId, { name, progress: name === "im_send" && isProgress(args) });
    } else if (turn && event.type === "tool/result") {
      const { toolCallId: callId, isError } = event.data.message;
      const call = turn.calls.get(callId);
      turn.calls.delete(callId);
      if (!isError && call?.progress) turn.stopTyping?.();
      else if (!isError && call) {
        const { name } = call;
        const actions = name === "shell" ? (event.data.meta as { paActions?: { name: string; success: boolean; progress?: boolean }[] } | undefined)?.paActions : undefined;
        turn.lastSuccessfulTool = actions?.length ? actions.findLast(a => a.success && !a.progress)?.name ?? turn.lastSuccessfulTool : name;
        if (name === "coding" || name === "browser") turn.delegated = true;
        if (name === "im_send" || name === "voice_call") {
          recordSent(turn);
          turn.stopTyping?.();
        }
      }
    } else if (turn && event.type === "turn/end") {
      const { number, replyTo, web, lastSuccessfulTool, stopTyping, reminder, delegated, sent, progressed, hasText, voice } = turn;
      turn = undefined;
      stopTyping?.();
      const { reason } = event.data;
      // A successfully started worker will wake this parent on settlement.
      // A wait turn needs no second inference just to announce the wait.
      // A progress update may also be about a worker from an earlier turn.
      const waiting = (delegated || progressed) && ctx.agents.list().some(child =>
        child.session.header.parentSession === id && child.session.header.origin === "subagent" && child.status === "running");
      if (reminder && !sent && !waiting && !voice && hasText) {
        // A second plain answer is still internal, even if it claims delivery.
        channel("pa.trace").publish({ action: "im.reply", status: "no-dispatch", sessionId: id, turn: number });
      }
      if (reason.kind === "completed" && !sent && (hasText || progressed) && !voice && !reminder && !waiting) {
        // Let DSH finish publishing turn/end and settle the current driver before followup.
        setImmediate(() => {
          if (disposed) return;
          try {
            const agent = ctx.agents.get(id);
            if (!agent) return;
            agent.followup(createUserMessage({
              source: { kind: "pa-imgateway", form: "notice", summary: progressed ? "上一轮只发了进度。" : "上一轮正文未送达。",
                ...(replyTo === undefined ? {} : { replyTo }), ...(web === undefined ? {} : { web }) },
              content: [{ type: "text", text: progressed ? progressReminder : reminderText }],
            }));
          } catch {
            logger.debug("漏发提醒未加入会话");
          }
        });
      }
      const answered = lastSuccessfulTool === "im_send" || lastSuccessfulTool === "voice_call";
      if (replyTo && ["error", "blocked", "interrupted", "aborted"].includes(reason.kind)
        && !(reason.kind === "blocked" && sent && answered)
        && !((answered || reminder) && reason.kind === "error" && reason.error.code === "EMPTY_RESPONSE")) {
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
    description: "给用户发消息，回执标明送达状态。",
    parameters: {
      morning:{type:"boolean",description:"仅晨报发送设为 true"},items:{type:"array",items:{type:"string"},description:"本次晨报实际覆盖的待看编号"},
      text: { type: "string", required: true, description: "回复正文" },
      progress: { type: "boolean", description: "开工前的一句话或中途进展设为 true，之后仍要发结果。答复本身不填" },
      options: { type: "array", items: { type: "string" }, description: "可点选的回答" },
      files: { type: "array", items: { type: "string" }, description: "本机文件，相对路径以会话工作目录为准" },
      topic: { type: "string", description: "关联已有现状卡的 T-N 编号，日常消息留空" },
      to: { type: "string", description: "通道或会话 ID。留空回用户最后说话的地方，本轮无来信就发最近用过的 IM 私聊" },
      voice: { type: "string", description: "想用语音聊时填写口语正文。用户用语音说话时可以用，平时也可以自然地选用。text 保留可读内容。" },
    },
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    async execute(args, { agent, callId, signal }) {
      if (!agent || !mainAuthority(ctx,agent,id)) throw new Error("失败：未授权的会话");
      const session = agent.session.id;
      const current = session === id ? turn : branchTurns.get(agent.session);
      if (!current) throw new Error("失败：当前会话没有活动轮次");
      const { number, replyTo, web } = current;
      const text = args.text.trim();
      if (!text) throw new Error("失败：正文不能为空");
      const to = args.to?.trim();
      const bus = ctx.get("paAgentmsg") as { isVoiceBranch?(agent: object): boolean } | undefined;
      if (!to && (current.relay || bus?.isVoiceBranch?.(agent)))
        throw new Error("通话回复经语音播报。另发文字请指定已绑定的 IM 通道。");
      // The same text to the same place twice in a row is a model slip.
      const sameText = JSON.stringify([to ?? "", text, args.files ?? [], args.voice ?? ""]);
      if (current.sentTexts?.has(sameText)) {
        if (!args.progress) recordSent(current);
        return "刚发过同样的话";
      }
      current.pending ??= new Set();
      const pending = current.pending;
      if (pending.has(sameText)) return "排队中，同一条消息正在投递";
      pending.add(sameText);
      try {
        const remember = () => {
          if (current.pending !== pending) return;
          current.sentTexts ??= new Set();
          current.sentTexts.add(sameText);
          // CLI delivery is nested in shell, so the outer tool result is not named im_send.
          recordSent(current, args.progress);
          current.stopTyping?.();
          current.stopTyping = undefined;
          current.route = undefined;
        };
        const voice = ctx.get("paVoice") as PaVoice | undefined;
        const route = !to && web ? { web: true } : await imOperation(() => host.resolveImRoute(to, replyTo));
        if ("error" in route) throw new Error(`失败：${route.error}`);
        // The web client renders Main's own tool records only. A private fork
        // has no web delivery receipt and must not create one in the bus or L0.
        if ("web" in route && session !== id) throw new Error("分支没有已绑定的 IM 通道，消息未送达。");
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
        const delivery = imSend ? await imOperation(() => imSend.call(service, { session, text, options: args.options, topic: args.topic })) : undefined;
        if (delivery && "error" in delivery) throw new Error(delivery.error);
        const brief=service as {morningReceipt?(key:string,confirmed:boolean,items:string[]):void}|undefined;
        if ("web" in route) {
          if(args.morning&&delivery)brief?.morningReceipt?.(delivery.key,true,args.items??[]);
          remember();
          return "已显示在网页";
        }
        const { key, buttons, topic } = delivery ?? {
          key: `im:${session}:${number}:${callId}`, topic: args.topic,
          buttons: args.options?.map((label, index) => ({ id: String(index + 1), label })),
        };
        if(args.morning)brief?.morningReceipt?.(key,false,args.items??[]);
        const result = await imOperation(() => host.sendReply({ ...route, key, text, buttons, topic, attachments }));
        channel("pa.trace").publish({sessionId:session,turn:number,callId,action:"im.send",deliveryId:key,status:result.delivered?"confirmed":result.reason});
        if(args.morning&&result.delivered)brief?.morningReceipt?.(key,true,[]);
        if (result.delivered || result.reason === "queued" || result.reason === "uncertain") remember();
        if (result.delivered) return `已送达（${result.channel}）`;
        if (result.reason === "queued") return "排队中，网关将自动补发";
        if (result.reason === "uncertain") return "发送结果不明，等待核对";
        throw new Error(result.reason === "stopped" ? "失败：通道网关已停止" : "失败：通道不支持这条消息");
      } finally {
        pending.delete(sameText);
      }
    },
  }), { when: ({ agent }) => mainAuthority(ctx,agent,id) });
}

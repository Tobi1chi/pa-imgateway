import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { defineTool } from "@deepseek-ai/dsh-tools";

// A branch shares execution authority, never its parent's active turn.
export function mainAuthority(ctx: Context, agent: { session: { id: string } }, id: SessionId) {
  if (agent.session.id === id) return true;
  const fork = ctx.get("paFork" as never) as {
    isInherited(agent: unknown): boolean;
    info(agent: unknown): {rootId:string} | undefined;
  } | undefined;
  return !!fork?.isInherited(agent) && fork.info(agent)?.rootId === id;
}

interface VoiceCaller {
  callUser(key: string, reason: string, tone?: "urgent" | "gentle", checkIn?: { opener?: string; questions?: string[] }): Promise<boolean>;
}

export function installVoiceCall(ctx: Context, id: SessionId) {
  ctx.tools.register(defineTool({
    name: "voice_call",
    description: "向用户已配对的手机发起实时语音通话，返回来电邀请的投递结果。",
    parameters: {
      reason: { type: "string", required: true, description: "向用户显示的简短来电缘由" },
      urgent: { type: "boolean", description: "只有这件事需要主人马上决定时才设为 true，手机显示急事来电。" },
      opener: { type: "string", description: "想你来电的简短开场白，默认是在干嘛呢。" },
      questions: { type: "array", items: { type: "string" }, description: "想你来电里最多两句轻松的问话。" },
    },
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    async execute(args, { agent, callId }) {
      if (!agent || !mainAuthority(ctx,agent,id)) throw new Error("只有主 PA 可以发起来电");
      const reason = args.reason.trim();
      if (!reason) throw new Error("请填写来电缘由");
      const voice = ctx.get("paVoice") as VoiceCaller | undefined;
      if (!voice) throw new Error("实时通话服务未启用");
      const delivered = await voice.callUser(`voice-call:${agent.session.id}:${callId}`, reason, args.urgent ? "urgent" : "gentle", {
        opener: args.opener, questions: args.questions,
      });
      if (!delivered) throw new Error("来电邀请未能送达");
      return "已向手机发起来电，等待用户接听";
    },
  }), { when: ({ agent }) => mainAuthority(ctx,agent,id) && Boolean(ctx.get("paVoice")) });
}

import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { installModelSelection, type Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage, type ContentBlock } from "@deepseek-ai/dsh-llm";
import { SessionSeq, type Session, type SessionEvent, type SessionId } from "@deepseek-ai/dsh-session";
import { SessionPersistenceNotFoundError } from "@deepseek-ai/dsh-session-persistence";
import type { MainSession, UserMessage } from "@pa-imgateway/core";

export interface Source {
  kind: string;
  paMessage?: Pick<UserMessage, "id" | "channel" | "conversation">;
  paMessageIds?: readonly string[];
}

function contains(event: SessionEvent | undefined, id: string): boolean {
  const matches = (source: Source) => source.paMessage?.id === id || source.paMessageIds?.includes(id) === true;
  if (event?.type === "user/message") return matches(event.data.source as Source);
  return event?.type === "agent/inbox/spliced" && event.data.inserted.some(message => matches(message.source as Source));
}

function hasMessage(session: Session, id: string): boolean {
  for (let i = session.seq - 1; i >= 0; i--) if (contains(session.eventAt(SessionSeq(i)), id)) return true;
  return false;
}

export function mainSession(
  ctx: Context, sessionId: SessionId, dataDir: string, parts: (m: UserMessage) => Promise<ContentBlock[]>, signal: AbortSignal,
): MainSession {
  let boot: Promise<Agent> | undefined;
  let tail = Promise.resolve();
  const checkOwnership = () => {
    signal.throwIfAborted();
    if (ctx.get("paAgentmsg")) throw new Error("paAgentmsg 已接管主会话");
  };
  const ensureAgent = async () => {
    checkOwnership();
    const live = ctx.agents.get(sessionId);
    if (live) return live;
    boot ??= (async () => {
      const cwd = resolve(dataDir, "workspace");
      await mkdir(cwd, { recursive: true });
      checkOwnership();
      const agentOptions = ctx.agentDefaultModel.currentSelection();
      const setup = (agentCtx: Context) => { installModelSelection(agentCtx); };
      try {
        return (await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup, signal })).agent;
      } catch (error) {
        if (!(error instanceof SessionPersistenceNotFoundError)) throw error;
      }
      checkOwnership();
      return (await ctx.agents.create({ sessionId, meta: { cwd }, agentOptions, setup, signal })).agent;
    })();
    const attempt = boot;
    try { return await attempt; }
    finally { if (attempt === boot) boot = undefined; }
  };
  const flush = async (session: Session) => {
    if (!await ctx.sessions.flush(session)) throw new Error("没有会话持久化服务");
  };
  return {
    async hasMessage(id) {
      const live = ctx.agents.get(sessionId);
      if (live) {
        if (!hasMessage(live.session, id)) return false;
        await flush(live.session);
        return true;
      }
      const persistence = ctx.get("sessionPersistence");
      if (!persistence) return false;
      try {
        const handle = await persistence.open(sessionId, "read", { signal });
        try {
          const { events } = await handle.read();
          return events.some(event => contains(event, id));
        } finally { await handle.close(); }
      } catch (error) {
        if (error instanceof SessionPersistenceNotFoundError) return false;
        throw error;
      }
    },
    followup(m) {
      const work = tail.then(async () => {
        const agent = await ensureAgent();
        if (!hasMessage(agent.session, m.id)) {
          const content = await parts(m);
          checkOwnership();
          const paMessage = { id: m.id, channel: m.channel, conversation: m.conversation };
          agent.followup(createUserMessage({ content, source: { kind: "user" as const, paMessage } }));
        }
        await flush(agent.session);
      });
      tail = work.catch(() => {});
      return work;
    },
  };
}

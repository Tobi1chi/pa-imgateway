import type { Context } from "@deepseek-ai/cordis";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { ChannelHost } from "@pa-imgateway/core";
import type { Source } from "./main.ts";
import type { Config } from "./settings.ts";

export function textOf(content: readonly ContentBlock[]): string {
  return content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
}

interface Turn {
  id: string;
  sources: Source[];
  origin?: string;
  text: string;
  stream: string;
  toolCall: boolean;
  attempt?: string;
}

export function installRelay(
  ctx: Context, id: SessionId, host: ChannelHost, config: NonNullable<Config["relay"]>,
) {
  let turn: Turn | undefined;
  const { relay } = host;
  const admit = (current: Turn) => {
    const sources = current.sources.splice(0);
    const user = sources.findLast(source => source.kind === "user" || source.paMessage);
    if (!user && current.origin !== undefined) return;
    const paMessage = user?.paMessage;
    if (paMessage) {
      const registered = host.status().some(s => s.id === paMessage.channel && s.state !== "stopped" && s.state !== "unavailable");
      if (current.origin === paMessage.id) return;
      relay.begin({ turnId: current.id, messageIds: [paMessage.id], previousText: current.text, suppress: !registered });
      current.origin = paMessage.id;
      current.text = "";
    } else if (user) {
      relay.begin({ turnId: current.id, messageIds: [], previousText: current.text, suppress: true });
      current.origin = "external";
      current.text = "";
    } else if (sources.some(s => (config.kinds ?? ["schedule"]).includes(s.kind))) {
      relay.begin({ turnId: current.id, messageIds: [] });
      current.origin = "schedule";
    }
  };

  ctx.on("session/event", (session, event) => {
    if (session.id !== id) return;
    if (event.type === "turn/start") {
      turn = { id: `${session.id}:${event.data.turn}`, sources: [], text: "", stream: "", toolCall: false };
    } else if (turn && event.type === "user/message") {
      turn.sources.push(event.data.source as Source);
    } else if (turn && event.type === "assistant/message") {
      admit(turn);
      if (!event.data.message.content.some(block => block.type === "tool-call") && !event.data.interrupted) {
        turn.text = textOf(event.data.message.content);
      } else if (turn.origin) relay.delta(turn.id, turn.text);
    } else if (turn && event.type === "turn/end") {
      const current = turn;
      turn = undefined;
      admit(current);
      const failed = ["error", "blocked", "interrupted", "aborted"].includes(event.data.reason.kind);
      if (current.origin) void relay.end(current.id, current.text, { failed }).catch(() => ctx.logger.warn("通道回复暂未保存"));
    }
  });
  ctx.on("agent/assistant-stream", ({ agent, frame }) => {
    if (!turn || agent.session.id !== id) return;
    if (frame.type === "start") {
      admit(turn);
      turn.attempt = frame.attemptId;
      turn.stream = "";
      turn.toolCall = false;
    }
    if (!turn.origin || frame.attemptId !== turn.attempt || frame.type !== "chunk") return;
    const { chunk } = frame;
    if (chunk.type === "tool-call-delta" || (chunk.type === "block-start" && chunk.blockType === "tool-call")) {
      turn.toolCall = true;
      relay.delta(turn.id, turn.text);
    }
    if (chunk.type === "text-delta" && !turn.toolCall) {
      turn.stream += chunk.text;
      relay.delta(turn.id, turn.stream);
    }
  });
}

import type { Context } from "@deepseek-ai/cordis";
import { SessionSeq } from "@deepseek-ai/dsh-session";
import type { ApprovalRequest } from "@deepseek-ai/dsh-user-approval";
import type { ApprovalOutcome, ChannelHost } from "@pa-imgateway/core";

import { approvalFile } from "./approval-file.ts";
import { argumentPreview } from "./argument-preview.ts";

function findToolCall(request: ApprovalRequest) {
  if (!request.callId) return undefined;
  const { session } = request.agent;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const event = session.eventAt(SessionSeq(seq));
    if (event?.type === "tool/call" && event.data.callId === request.callId) return event;
  }
}
const decision = (outcome: ApprovalOutcome) => outcome === "allowed-once" || outcome === "rejected";

export function installApproval(ctx: Context, host: ChannelHost, showArguments: boolean) {
  ctx.on("approval/request", async (request, next) => {
    const cancel = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, cancel.signal]) : cancel.signal;
    const web = Promise.resolve().then(next).catch((): ApprovalOutcome => "unavailable");
    const call = findToolCall(request);
    const channel = host.requestApproval({
      id: call ? `${request.agent.session.id}:${call.seq}` : undefined,
      toolName: request.toolName,
      reason: request.displayReason?.["zh-CN"] ?? request.displayReason?.zh ?? request.reason,
      fileName: showArguments && call ? approvalFile(request.toolName, call.data.arguments) : undefined,
      detail: showArguments && call ? argumentPreview(call.data.arguments) : undefined, signal,
    });
    const first = await Promise.race([
      web.then(outcome => ({ web: true, outcome })),
      channel.then(outcome => ({ web: false, outcome })),
    ]);
    if (first.web && decision(first.outcome)) {
      cancel.abort("pa-answered-elsewhere");
      return first.outcome;
    }
    if (first.web) {
      const outcome = await channel;
      return outcome === "unavailable" ? first.outcome : outcome;
    }
    if (first.outcome === "unavailable") return web;
    return first.outcome;
  }, true);
}

export function removesFiles(tool: string, args: unknown): boolean {
  if (tool !== "bash" && tool !== "pwsh" || typeof args !== "object" || args === null) return false;
  const command: unknown = Reflect.get(args, "command");
  return typeof command === "string" &&
    /(?:^|[;&|\n(]|\b(?:then|do|else|sudo|command|env)\s+)\s*(?:[\w./-]*\/)?(?:rm|rmdir|unlink|trash|Remove-Item|del)(?=\s|$)|\bfind\s+[^\n;&|]*\s-delete(?=\s|$)/i.test(command);
}

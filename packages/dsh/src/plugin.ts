import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/cordis-plugin-loader";
import type {} from "@deepseek-ai/dsh-settings";
import type {} from "@deepseek-ai/dsh-agent-default-model";
import type { ImageMediaType } from "@deepseek-ai/dsh-attachment";
import type { ImageBlock } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { createChannelHost, toContentParts, type Attachment, type PaAgentmsg, type PaImGateway, type Transcriber } from "@pa-imgateway/core";
import { installApproval, removesFiles } from "./approval.ts";
import { installImSend } from "./im-send.ts";
import { mainSession } from "./main.ts";
import { configSchema, defaultRules, paDataDir, type ApprovalRules, type Config as Settings } from "./settings.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    paImGateway: PaImGateway<ImageBlock> & { requiresApproval?(action: keyof ApprovalRules | "payment"): boolean };
    paAgentmsg: PaAgentmsg;
    paTranscriber: Transcriber;
  }
}

export const name = "pa-imgateway";
export const inject = ["agents", "sessions", "agentDefaultModel", "tools", "workingDirectory"];
export const Config = configSchema;

export function apply(ctx: Context, config: Settings) {
  const dataDir = config.dataDir ?? paDataDir();
  const directory = join(dataDir, "pa-imgateway", "gateway");
  const sessionId = SessionId(config.mainSessionId ?? "pa-main");
  const shutdown = new AbortController();
  const content = (attachments: Attachment[]) => {
    // Owner messages are instructions, exempt from inspection of external content.
    const store = ctx.get("attachments");
    let count = 0;
    let bytes = 0;
    return toContentParts<ImageBlock>(attachments, {
      async saveImage(a) {
        if (!store || !store.imageLimits.mediaTypes.includes(a.mime as ImageMediaType)) return;
        const { size } = await stat(a.path);
        const limits = store.imageLimits;
        if (count >= limits.maxImagesPerMessage || size > limits.maxImageBytes || bytes + size > limits.maxMessageImageBytes) return;
        const attachment = await store.saveImage({ data: await readFile(a.path), mediaType: a.mime as ImageMediaType, name: a.name });
        count++;
        bytes += size;
        return { type: "image", attachment };
      },
    });
  };
  let loaded = false;
  const host = createChannelHost({
    dataDir: directory, config,
    main: mainSession(ctx, sessionId, dataDir, async m => [
      ...(m.text ? [{ type: "text" as const, text: m.text }] : []), ...await content(m.attachments),
    ], shutdown.signal),
    ready: () => loaded,
    agentmsg: () => ctx.get("paAgentmsg"),
    transcriber: () => ctx.get("paTranscriber"),
    log: (level, message) => ctx.logger[level](message),
  });
  const requiresApproval = (action: keyof ApprovalRules | "payment") => {
    const rules = config.approval?.rules;
    const selected = rules && ("get" in rules ? rules.get() : rules);
    return action === "payment" || (selected?.[action] ?? defaultRules[action]);
  };
  ctx.inject(["settings"], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
  });
  ctx.on("tools/pre-execute", async (exec, next) => {
    const downstream = await next();
    if (!requiresApproval("deleteFile") || !removesFiles(exec.name, exec.arguments)
      || downstream.kind === "deny" || downstream.kind === "cancel" || downstream.kind === "ask") return downstream;
    const zh = "允许执行这条删除文件的命令？";
    return { kind: "ask", reason: zh, displayReason: { en: "Allow this file deletion command?", zh } };
  });
  ctx.provide("paImGateway", {
    requiresApproval,
    register: host.register, unavailable: host.unavailable, status: host.status, deliver: host.deliver, toContentParts: content,
  });

  let agentmsg: PaAgentmsg | undefined;
  let unset: (() => void) | undefined;
  const refreshRecipient = () => {
    if (shutdown.signal.aborted) return;
    const service = ctx.get("paAgentmsg");
    if (agentmsg === service) return;
    unset?.();
    agentmsg = service;
    unset = service?.setUserRecipient(host.recipient);
    void host.drain().catch(() => ctx.logger.warn("待投递消息暂未处理"));
  };
  ctx.on("internal/service", (key) => { if (key === "paAgentmsg") refreshRecipient(); });
  refreshRecipient();
  installImSend(ctx, sessionId, host);
  void Promise.resolve().then(() => ctx.get("loader")?.await()).then(() => {
    if (shutdown.signal.aborted) return;
    loaded = true;
    return host.drain();
  }).catch(() => ctx.logger.warn("通道投递初始化暂未完成"));
  installApproval(ctx, host, config.approval?.showArguments ?? true);
  ctx.effect(() => {
    const keepAlive = setInterval(() => {}, 60_000);
    return async () => {
      clearInterval(keepAlive);
      shutdown.abort();
      unset?.();
      await host.stop();
    };
  });
}

import type { DeepPartial, HostConfig } from "./types.ts";

export function hostConfig(config: DeepPartial<HostConfig> = {}): HostConfig {
  return {
    mainSessionId: config.mainSessionId ?? "pa-main",
    pairing: { ttlMs: 600_000, replyCooldownMs: 600_000, codeLength: 6, ...config.pairing },
    group: config.group ?? "mention-only",
    approval: { timeoutMs: 1_800_000, style: "detail", showArguments: true, allowRevise: false, ...config.approval },
    topics: config.topics ?? "quote",
    delivery: {
      retryBaseMs: 2000, retryMaxMs: 300_000, switchAfterMs: 30_000, sendTimeoutMs: 60_000,
      minUploadBytesPerSecond: 65_536, attachmentWaitMs: 600_000, unsupportedMaxAttempts: 5, orderHoldMs: 30_000,
      onUnknown: "hold", ...config.delivery, order: ["preferred", "recent"],
      target: (config.delivery?.target ?? "dm") as HostConfig["delivery"]["target"],
    },
    voice: { transcribeTimeoutMs: 60_000, ...config.voice },
    relay: { streaming: "auto", streamFirstMs: 1500, streamEveryMs: 1000, kinds: ["schedule"], ...config.relay },
    typing: config.typing ?? true,
    retention: { inboundBodyDays: 30, inboundIdDays: 180, outboundDays: 90, ...config.retention },
  };
}

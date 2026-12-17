import { defaultDataDir, loadConfig } from "./config.ts";
import { createWeComAdapter, type ChannelAdapter } from "./index.ts";

export const name = "pa-imgateway-wecom";
export const inject = ["paImGateway"];

export interface Config { dataDir?: string }

interface PluginContext {
  get(name: "paImGateway"): {
    register(adapter: ChannelAdapter): () => void;
    unavailable?(id: string, detail: string): (() => void) | undefined;
  };
  effect(run: () => void | (() => void | Promise<void>)): void;
  logger(name: string): Record<"info" | "warn" | "error", (message: string) => void>;
}

export function apply(ctx: PluginContext, config: Config = {}) {
  const bus = ctx.get("paImGateway");
  const logger = ctx.logger(name);
  const loaded = loadConfig(config.dataDir ?? defaultDataDir());
  ctx.effect(() => {
    if (!loaded.ok) {
      logger.warn(loaded.detail);
      const unregister = bus.unavailable?.("wecom", loaded.detail);
      return () => unregister?.();
    }

    const adapter = createWeComAdapter({ ...loaded.config, log: (level, message) => logger[level](message) });
    const unregister = bus.register(adapter);
    return async () => {
      try {
        unregister();
      } finally {
        await adapter.stop().catch(() => logger.error("停止企业微信通道时发生错误。"));
      }
    };
  });
}

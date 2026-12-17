import { join } from "node:path";
import { createFeishuAdapter, loadFeishuConfig } from "./index.ts";
import type { FeishuOptions, PaImGateway } from "./types.ts";

export const name = "pa-imgateway-feishu";
export const inject = ["paImGateway"];

interface PluginContext {
  paImGateway: PaImGateway & { unavailable?(id: "feishu", detail: string): undefined | (() => void) };
  logger?: Record<Parameters<NonNullable<FeishuOptions["log"]>>[0], (message: string) => void>;
  effect(execute: () => () => void | Promise<void>): unknown;
}

function unavailable(ctx: PluginContext, detail: string): void {
  if (ctx.paImGateway.unavailable) {
    ctx.effect(() => ctx.paImGateway.unavailable?.("feishu", detail) ?? (() => {}));
  }
}

export function apply(ctx: PluginContext, config: { dataDir?: string; timeouts?: FeishuOptions["timeouts"] } = {}): void {
  const base = config.dataDir ?? process.env.PA_DATA_DIR;
  if (!base) {
    unavailable(ctx, "请设置 PA_DATA_DIR，或通过 DSH bundle 配置 PA 数据目录。");
    return;
  }
  const dataDir = join(base, "pa-imgateway", "feishu");
  const loaded = loadFeishuConfig(dataDir);
  if (!loaded.ok) {
    unavailable(ctx, loaded.detail);
    return;
  }
  ctx.effect(() => {
    const adapter = createFeishuAdapter({
      dataDir, config: loaded.config, timeouts: config.timeouts,
      log: (level, message) => ctx.logger?.[level](message),
    });
    const unregister = ctx.paImGateway.register(adapter);
    return async () => {
      try {
        await unregister();
      } finally {
        await adapter.stop();
      }
    };
  });
}

import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { createTelegramAdapter, loadConfig, type PaImGateway } from "../core/index.ts";
import { stateDirectory } from "../core/config.ts";

type PluginContext = Context & { paImGateway: Pick<PaImGateway, "register"> & Partial<Pick<PaImGateway, "unavailable">> };

export const name = "pa-imgateway-telegram";
export const inject = ["paImGateway"];
export interface Config { dataDir?: string }
export const Config = Schema.object({
  dataDir: Schema.string().description("PA 数据根目录。可通过 PA_DATA_DIR 设置，默认取 DSH 主目录下的 pa。"),
});

export function apply(ctx: Context, config: Config = {}) {
  const logger = ctx.logger(name);
  const stateDir = stateDirectory(config.dataDir);
  const loaded = loadConfig(stateDir);
  const channels = (ctx as PluginContext).paImGateway;
  if (!loaded.ok) {
    logger.warn(loaded.detail);
    ctx.effect(() => channels.unavailable?.("telegram", loaded.detail) ?? (() => {}));
    return;
  }
  loaded.warnings.forEach(warning => { logger.warn(warning); });
  const adapter = createTelegramAdapter({ config: loaded.config, stateDir, logger });
  ctx.effect(() => {
    const unregister = channels.register(adapter);
    return async () => {
      try {
        unregister();
      } finally {
        await adapter.stop();
      }
    };
  });
}

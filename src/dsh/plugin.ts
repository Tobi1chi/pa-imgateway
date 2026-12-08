import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import {
  createAppAdapter, gatewayBinder, gatewayDirectory, loadConfig, stateDirectory,
  type PaImGateway, type WebServerLike,
} from "../core/index.ts";

type PluginContext = Context & {
  paImGateway: Pick<PaImGateway, "register"> & Partial<Pick<PaImGateway, "unavailable">>;
  webServer: WebServerLike;
};

export const name = "pa-imgateway-app";
export const inject = ["paImGateway", "webServer"];
export interface Config { dataDir?: string }
export const Config = Schema.object({
  dataDir: Schema.string().description("PA 数据根目录。可通过 PA_DATA_DIR 设置，默认取 DSH 主目录下的 pa。"),
});

export function apply(ctx: Context, config: Config = {}) {
  const logger = ctx.logger(name);
  const stateDir = stateDirectory(config.dataDir);
  const { paImGateway: channels, webServer } = ctx as PluginContext;
  const loaded = loadConfig(stateDir);
  if (!loaded.ok) {
    logger.warn(loaded.detail);
    ctx.effect(() => channels.unavailable?.("app", loaded.detail) ?? (() => {}));
    return;
  }
  const adapter = createAppAdapter({
    stateDir, webServer, config: loaded.config, logger,
    binder: gatewayBinder(gatewayDirectory(stateDir), logger),
  });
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

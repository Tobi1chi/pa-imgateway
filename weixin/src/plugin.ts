import { homedir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { createWeixinAdapter, type PaImGateway } from "./index.ts";

export const name = "pa-imgateway-weixin";
export const inject = ["paImGateway"];

export interface Config { dataDir?: string }
export const Config: Schema<Config> = Schema.object({ dataDir: Schema.string() });

export function apply(ctx: Context, config: Config = {}): void {
  const channels: PaImGateway = ctx.get("paImGateway");
  const dataDir = config.dataDir || process.env.PA_DATA_DIR
    || join(process.env.DSH_HOME || join(homedir(), ".dsh"), "pa");
  ctx.effect(() => {
    const adapter = createWeixinAdapter({ dataDir, logger: ctx.logger(name) });
    const unregister = channels.register(adapter);
    return async () => {
      try { unregister(); } finally { await adapter.stop(); }
    };
  });
}

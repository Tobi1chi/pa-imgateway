#!/usr/bin/env node
import { rm } from "node:fs/promises";
import { parseArgs } from "node:util";
import qrcode from "qrcode-terminal";
import { gatewayBinder } from "../src/core/binding.ts";
import { gatewayDirectory, loadConfig, settings, stateDirectory, validBaseUrl } from "../src/core/config.ts";
import { createPairCode, pairUrl } from "../src/core/pairing.ts";
import { Store } from "../src/core/store.ts";

const usage = `用法
  pa-app-pair [--data-dir PA目录] [--host https://基址]   生成一次性配对码和二维码
  pa-app-pair list                                       列出已配对的手机
  pa-app-pair revoke <设备ID>                             解除配对`;

function qr(text: string): Promise<string> {
  return new Promise(resolve => qrcode.generate(text, { small: true }, resolve));
}

async function main(): Promise<number> {
  const parse = () => parseArgs({ options: { "data-dir": { type: "string" }, host: { type: "string" }, help: { type: "boolean", short: "h" } }, allowPositionals: true });
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch {
    console.error(usage);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help) { console.log(usage); return 0; }
  const [command = "pair", ...args] = positionals;
  const stateDir = stateDirectory(values["data-dir"]);
  const loaded = loadConfig(stateDir);
  if (!loaded.ok) { console.error(loaded.detail); return 1; }
  const config = settings(loaded.config);
  const store = new Store(stateDir);
  try {
    switch (command) {
      case "pair": {
        if (args.length) { console.error(usage); return 1; }
        const host = (values.host ?? config.publicUrl)?.replace(/\/+$/, "");
        if (host !== undefined && !validBaseUrl(host)) {
          console.error("--host 应是不带路径的 https 基址，例如 https://pa-host.example.ts.net。");
          return 1;
        }
        const { code, expiresAt } = createPairCode(store, Date.now(), config.pairTtlMs);
        const minutes = Math.round(config.pairTtlMs / 60_000);
        console.log(`配对码：${code}（${minutes} 分钟内有效，只能用一次，到期时间 ${new Date(expiresAt).toLocaleTimeString()}）`);
        if (!host) {
          console.log("没有主机基址，所以不画二维码。在 App 里手动输入基址和配对码，或者用 --host 指定，或在 config.json 写 publicUrl。");
          return 0;
        }
        const url = pairUrl(host, code);
        console.log(`用 App 扫下面的二维码，或手动输入基址 ${host} 和配对码。`);
        console.log(await qr(url));
        console.log(url);
        return 0;
      }
      case "list": {
        const devices = store.devices();
        if (!devices.length) console.log("还没有配对的手机。");
        for (const d of devices) {
          const seen = d.lastSeen ? new Date(d.lastSeen).toLocaleString() : "从未连接";
          console.log(`${d.id}  ${d.name}  ${d.platform}  最近连接 ${seen}  序号 ${d.seq} 已确认 ${d.acked}`);
        }
        return 0;
      }
      case "revoke": {
        if (args.length !== 1) { console.error(usage); return 1; }
        const { removed, files } = store.removeDevice(args[0]);
        await Promise.all(files.map(path => rm(path, { force: true })));
        gatewayBinder(gatewayDirectory(stateDir)).unbind(args[0]);
        if (!removed) { console.error("找不到这台手机。"); return 1; }
        console.log("已解除配对。运行中的 PA 会在几秒内断开这台手机。");
        return 0;
      }
      default:
        console.error(usage);
        return 1;
    }
  } finally {
    store.close();
  }
}

process.exitCode = await main();

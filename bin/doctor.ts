import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { ACCOUNT, CHANNEL, configPath, defaultAvatar, gatewayDirectory, loadConfig, settings, stateDirectory } from "../src/core/config.ts";
import { Store } from "../src/core/store.ts";

function doctor(): number {
  let dataDir: string | undefined;
  try {
    dataDir = parseArgs({ options: { "data-dir": { type: "string" } } }).values["data-dir"];
  } catch {
    console.error("用法：npm run doctor -- --data-dir <PA 数据根目录>");
    return 1;
  }
  const stateDir = stateDirectory(dataDir);
  const loaded = loadConfig(stateDir);
  if (!loaded.ok) {
    console.error(loaded.detail);
    return 1;
  }
  const config = settings(loaded.config);
  console.log(existsSync(configPath(stateDir)) ? `已读到配置：${configPath(stateDir)}` : `没有 ${configPath(stateDir)}，使用默认设置。`);
  console.log(config.publicUrl
    ? `二维码里的主机基址：${config.publicUrl}`
    : "还没设 publicUrl。pa-app-pair 需要 --host 才能画二维码。");
  console.log(`助理名字：${config.agentName}`);

  const avatar = config.avatarPath ?? defaultAvatar(stateDir);
  console.log(existsSync(avatar) ? `头像：${avatar}` : `没找到头像 ${avatar}，App 会显示默认头像。`);

  const store = new Store(stateDir);
  const devices = store.devices();
  store.close();
  console.log(devices.length ? `已配对 ${devices.length} 台手机。` : "还没有配对的手机。运行 npm run pair 生成配对码。");

  const gateway = join(gatewayDirectory(stateDir), "gateway.sqlite");
  if (!existsSync(gateway)) {
    console.error(`没找到通道网关数据库 ${gateway}。先启动装了 pa-imgateway 的 PA。`);
    return 1;
  }
  const db = new DatabaseSync(gateway, { readOnly: true });
  try {
    const bound = new Set((db.prepare("SELECT senderId FROM binding WHERE channel=? AND account=?").all(CHANNEL, ACCOUNT) as Array<{ senderId: string }>)
      .map(row => row.senderId));
    for (const device of devices) {
      console.log(`${device.name}（${device.id}）${bound.has(device.id) ? "已绑定为主人" : "没有绑定，重新配对一次即可"}`);
    }
    const status = db.prepare("SELECT state,detail FROM channel_status WHERE id=?").get(CHANNEL) as { state: string; detail: string | null } | undefined;
    if (status) console.log(`网关里的通道状态：${status.state}${status.detail ? `（${status.detail}）` : ""}`);
  } finally {
    db.close();
  }
  console.log("手机要能访问 DSH 网页服务的 /pa-app/ 路径。用 Tailscale 时，在主机上运行 tailscale serve 把 https 转到 DSH 网页端口。");
  return 0;
}

process.exitCode = doctor();

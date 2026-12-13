#!/usr/bin/env node
import { parseArgs } from "node:util";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { Store, STALE_MS } from "@pa-imgateway/core/store";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";

const { values, positionals } = parseArgs({ options: { "data-dir": { type: "string" }, help: { type: "boolean" } }, allowPositionals: true });
const [command = "status", ...args] = positionals;
const supplied = values["data-dir"];
const dataDir = supplied ? resolve(supplied) : process.env.PA_DATA_DIR ?? dshHomePath("pa");
const nested = join(dataDir, "pa-imgateway", "gateway");
const directory = supplied && existsSync(join(dataDir, "gateway.sqlite")) ? dataDir : nested;
const usage = "用法  pa-imgateway [--data-dir PA目录] status | pair <码> | pairs | bindings | unbind <通道> <账号> <发送者> | queue | retry <key>";
if (values.help) {
  console.log(usage);
} else if (!existsSync(join(directory, "gateway.sqlite"))) {
  console.error("还没有通道数据库。先启动装了 pa-imgateway 的 PA。");
  process.exitCode = 1;
} else {
  const store = new Store(directory);
  try {
    const now = Date.now();
    const fail = (message: string) => { console.error(message); process.exitCode = 1; };
    switch (command) {
      case "status": {
        const heartbeat = store.get<{ at: number }>("SELECT at FROM heartbeat");
        const alive = !!heartbeat && now - heartbeat.at < STALE_MS;
        console.log(alive ? "通道网关正在运行" : "通道网关未运行");
        const labels = { connected: "已连接", reconnecting: "正在重连", "needs-login": "需要登录",
          failed: "出错", starting: "正在启动", stopped: "已停止", unavailable: "未配置" };
        for (const state of store.statuses()) {
          const window = state.windowOpen == null || !alive ? "" : state.windowOpen ? " 发送窗口开着" : " 发送窗口已关";
          console.log(`${state.id}  ${alive ? labels[state.state] : labels.stopped}  ${state.bound ? "已绑定" : "未绑定"}  待发 ${state.pending}  待确认 ${state.uncertain}  失败 ${state.failed ?? 0}${state.lastFailure ? `  ${state.lastFailure}` : ""}${window}${state.detail ? `  ${state.detail}` : ""}`);
        }
        break;
      }
      case "pair": {
        if (args.length !== 1) { fail(usage); break; }
        const result = store.confirm(args[0], now);
        if (result.ok) console.log(`绑好了：${result.channel} / ${result.account} / ${result.name ?? result.senderId}`);
        else fail(result.reason === "expired" ? "配对码过期了。去通道里再发一句，拿个新码。" : "找不到这个配对码。");
        break;
      }
      case "pairs": {
        const pairs = store.pairs(now);
        if (!pairs.length) console.log("没有待确认的配对。");
        for (const p of pairs) console.log(`${p.code}  ${p.channel} / ${p.account} / ${p.name ?? p.senderId}  ${new Date(p.expiresAt).toISOString()} 到期`);
        break;
      }
      case "bindings": {
        const bindings = store.bindings();
        if (!bindings.length) console.log("还没有绑定的主人。");
        for (const b of bindings) console.log(`${b.channel}  ${b.account}  ${b.senderId}${b.name ? `  ${b.name}` : ""}`);
        break;
      }
      case "unbind":
        if (args.length !== 3) fail(usage);
        else if (store.unbind(args[0], args[1], args[2])) console.log("已解除绑定。");
        else fail("找不到这个绑定。");
        break;
      case "queue": {
        const queue = store.queue();
        if (!queue.length) console.log("没有待发消息。");
        for (const row of queue) console.log(`${row.key}  ${row.state === "failed" ? "发送失败" : row.state === "uncertain" ? "结果待确认" : row.state === "sending" ? "正在发" : "排队中"}${row.channel ? `  ${row.channel}` : ""}  尝试 ${row.attempts} 次${row.detail ? `  ${row.detail}` : ""}`);
        break;
      }
      case "retry":
        if (args.length !== 1) fail(usage);
        else if (store.retry(args[0], now)) console.log("已安排重试。");
        else fail("这个 key 没有待重试的消息。");
        break;
      default: fail(usage);
    }
  } finally {
    store.close();
  }
}

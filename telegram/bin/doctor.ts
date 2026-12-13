import { parseArgs } from "node:util";
import { loadConfig, loginDetail, stateDirectory, validToken } from "../src/core/config.ts";
import { ApiError, TelegramTransport, TransportError } from "../src/core/transport.ts";

async function doctor(): Promise<number> {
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
  console.log(`已读到配置：${stateDir}/config.json`);
  for (const warning of loaded.warnings) console.warn(warning);
  if (!loaded.warnings.length) console.log("配置文件权限是 0600。");

  let transport: TelegramTransport;
  try {
    transport = new TelegramTransport({ config: loaded.config, stateDir });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "连接配置有误，请检查 config.json。");
    return 1;
  }
  console.log(`本次连接方式：${transport.proxyDescription}`);
  if (!validToken(loaded.config.token)) {
    console.error(loginDetail(stateDir));
    return 1;
  }

  const operation = new AbortController();
  let step = "getMe";
  try {
    const bot = await transport.call(operation.signal, (api, signal) => api.getMe(signal));
    if (!Number.isSafeInteger(bot?.id)) throw new TransportError();
    const handle = bot.username ?? bot.active_usernames?.[0];
    const username = handle && /^[A-Za-z0-9_]+$/.test(handle) && transport.diagnosticName(handle) === handle
      ? `@${handle}` : undefined;
    const displayName = transport.diagnosticName(bot.first_name ?? "");
    console.log(`getMe 成功，当前 Bot 是 ${username ?? "未提供用户名"}${displayName ? `（${displayName}）` : ""}。`);
    if (username) console.log(`下一步，在 Telegram 打开 ${username}，点「开始」并按 PA 的提示完成配对。`);
    step = "getWebhookInfo";
    const webhook = await transport.call(operation.signal, (api, signal) => api.getWebhookInfo(signal));
    if (typeof webhook?.url !== "string") throw new TransportError();
    console.log(webhook.url
      ? "getWebhookInfo 成功。这个 Bot 已设置 webhook，启动 PA 通道会将它切换到长轮询。"
      : "getWebhookInfo 成功，当前未设置 webhook，可以使用长轮询。");
    console.log(bot.can_read_all_group_messages
      ? "群聊隐私模式已关闭，Bot 可以收到群里的普通消息。"
      : "群聊隐私模式已开启。若希望 Bot 收到普通群聊消息，请在 @BotFather 的 Bot Settings → Group Privacy 关闭隐私模式，再重新把 Bot 加入群。");
    return 0;
  } catch (error) {
    if (error instanceof ApiError && (error.code === 401 || error.code === 404)) {
      console.error(loginDetail(stateDir));
    } else {
      console.error(`${step} 没成功。${error instanceof TransportError && error.proxy
        ? "请检查代理是否在运行、地址和账号密码是否正确。" : "请检查连通性和代理设置，稍后再试。"}`);
    }
    return 1;
  } finally {
    transport.close();
  }
}

process.exitCode = await doctor();

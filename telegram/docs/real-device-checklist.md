# Telegram 真机测试清单

照着做一遍，大约 30 分钟。所有涉及真实账号的步骤都在这里，自动测试只用过假服务器。
记录方式是每项打 ✓，或写下看到了什么。**token 不要发给别人，也不要贴进聊天、截图或日志。**

## 0. 准备

- [ ] 手机或电脑上能正常使用 Telegram 账号。
- [ ] PA 主机上有 Node.js 24.9 或更高版本、DeepSeek Harness 0.2.2-rc.5。
- [ ] PA 主机上有一个能访问 Telegram 的代理，记下地址，例如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:7891`（以代理软件显示的为准）。
- [ ] 确认代理能通。把端口换成你的，打印出一个非 000 的数字（如 `302`、`200`）就是通了，超时或打印 `000` 是不通：

```bash
curl -sS -m 15 -o /dev/null -w '%{http_code}\n' -x http://127.0.0.1:7890 https://api.telegram.org
```

- [ ] 定一个数据目录，写进你的 shell 启动文件。后面每条命令和启动 PA 都要用同一个值：

```bash
export PA_DATA_DIR="$HOME/pa-data"
```

## 1. 用 BotFather 建一个 bot

1. 在 Telegram 里搜索 `@BotFather`，认准认证标记。
2. 发 `/newbot`。先起显示名（如“我的助理”），再起用户名（必须以 `bot` 结尾且没被占用）。
3. BotFather 回一串 token（形如 `数字:一长串字母`），下一步填进配置文件。
4. 想在群里用时（可选）：
   - 默认开着“隐私模式”，bot 只收得到指令和对它的回复，@ 提及能否收到见第 5 节实测。要让它看到群里全部消息：`/setprivacy` → 选你的 bot → Disable，然后把 bot 踢出群再拉进来。网关默认仍然只理 @ 它的消息。
   - 不打算进群：`/setjoingroups` → Disable。
5. 想在私聊里分话题（可选）：在 BotFather 的 bot 设置里打开话题（Topics / Threads）模式。

token 泄露了就对 BotFather 发 `/revoke`，把新 token 填进配置后重启。

## 2. 写配置

```bash
install -d -m 700 "$PA_DATA_DIR/pa-imgateway/telegram"
```

```bash
(umask 077; "${EDITOR:-nano}" "$PA_DATA_DIR/pa-imgateway/telegram/config.json")
```

文件内容（两处换成你自己的）：

```json
{
  "token": "从 BotFather 拿到的 token",
  "proxy": "http://127.0.0.1:7890"
}
```

```bash
chmod 600 "$PA_DATA_DIR/pa-imgateway/telegram/config.json"
```

其他选项一般不用动。`richMessages` 控制是否用 Telegram 新版的原生标题和表格（`auto` 默认、`always`、`off`）。`proxy` 填 `"direct"` 表示强制直连。

## 3. 安装并体检

先装通道网关。在 `pa-imgateway/gateway` 目录里依次执行（以它的 README 为准）：

```bash
npm install --ignore-scripts
```

```bash
npm run build
```

```bash
dsh plugin --profile pa add ./packages/dsh
```

再装 Telegram。在 `pa-imgateway/telegram` 目录里依次执行：

```bash
npm ci --omit=dev --ignore-scripts
```

```bash
node bin/doctor.ts --data-dir "$PA_DATA_DIR"
```

- [ ] 体检通过，显示了你的 bot 用户名。没通过就按它说的处理，多半是代理地址或 token。

```bash
dsh plugin --profile pa add "$PWD"
```

```bash
dsh --profile pa
```

另开一个终端，在 `pa-imgateway/gateway` 目录里看状态：

```bash
node packages/dsh/lib/bin/pa-imgateway.js status
```

- [ ] `telegram` 一行显示“已连接”。显示“未配置”时，后面的文字会说缺什么。

## 4. 配对

1. 用你自己的 Telegram 账号打开这个 bot，点“开始”，再发一句“你好”。bot 不能先找你说话，必须你先开口。
2. bot 回一条带配对码的消息。
3. 在 PA 主机上确认（还在 `host` 目录里，把 `<码>` 换成收到的配对码，10 分钟内有效）：

```bash
node packages/dsh/lib/bin/pa-imgateway.js pair <码>
```

- [ ] 配对成功后，PA 接着回应了你最后发的那句话。
- [ ] 用另一个账号给 bot 发消息：它只拿到配对码，说的话不会被当成指令。不要替它确认配对。

## 5. 功能实测

收消息（发给 bot，然后问 PA“刚才我发的是什么”）：

- [ ] 一张图片，带文字说明。
- [ ] 一次发 3 张图（相册），PA 当成**一条**消息处理。
- [ ] 一段语音（能否转成文字取决于语音模块装没装）。
- [ ] 一个 PDF，文件名带中文。
- [ ] 一个大于 20 MB 的文件：PA 说明拿不到，之后的消息照常收。
- [ ] 转发一条别人的消息，再发一个位置。
- [ ] 回复 PA 之前的某条消息，PA 知道你在回哪条。

发消息：

- [ ] 让 PA“用表格列出本周三件事，加一个标题和一段代码”。在**手机、桌面、网页版**各看一眼，标题和表格是原生样式。某个客户端显示“不支持的消息”时，在配置里加 `"richMessages": "off"` 后重启，并记下客户端和版本。
- [ ] 让 PA 写一篇很长的回答：分成几条也行，内容完整，没有半截代码块或乱码。
- [ ] 回复生成时能看到“正在输入”，消息内容逐步更新，最后内容完整。
- [ ] 让 PA 发一个文件和一张图片给你。
- [ ] 触发一次需要批准的操作：出现按钮，点一下后转圈很快停止，消息变成已选结果。再点旧按钮不会重复执行。
- [ ] 再触发一次审批，这回引用那条消息回“同意”，也能生效。

群与话题（可选）：

- [ ] 拉 bot 进群：只有 @ 它或回复它时才应答。隐私模式开着时重点确认 @ 能收到。
- [ ] 在开了话题的群里发消息，回复落在同一个话题。
- [ ] 开了私聊话题模式时，回复落在同一个话题，配对状态正常。

## 6. 掉线与恢复

- [ ] 停掉 PA，发两条消息，再启动：两条都收到，各一次。
- [ ] PA 开着时关掉代理 1 分钟，期间发消息，`status` 显示“正在重连”。恢复代理后自动变回“已连接”，消息补收。
- [ ] 让 PA 定一个 2 分钟后的提醒，然后关掉代理。恢复代理后提醒送达（装了别的通道时也可能从那边送达），且不重复。`status` 里有“待确认”时，先到聊天里看是否已经收到。
- [ ] 在手机上拉黑 bot，让 PA 发消息：`status` 里能看到待发或窗口关闭，装了别的通道时会改走别的通道。解除拉黑后恢复。
- [ ] 对 BotFather 发 `/revoke`：`status` 显示“需要登录”并提示换 token。填新 token、重启后恢复。
- [ ] 主机睡眠或换网络后，几分钟内自动恢复。

## 7. 收尾检查

- [ ] 搜 DSH 日志，找不到 token 和代理密码（用 token 冒号后面那串的前几位搜）。
- [ ] 记下不顺手的地方：延迟、格式、按钮排版、提示语。

可选长测：停用 8 天后再发消息，应能正常收到。Telegram 一周没有消息后会重置内部编号，适配器做了处理，目前只在假服务器上测过。

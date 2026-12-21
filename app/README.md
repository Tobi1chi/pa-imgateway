# PA 手机 App 通道

让 pa-mobile 手机 App 和 PA 聊天。适配器挂在 DSH 网页服务上，提供 WebSocket `/pa-app/ws` 和 `/pa-app/pair`、`/pa-app/files`、`/pa-app/avatar` 几个 HTTP 接口，按 pa-mobile 仓库的 `docs/protocol.md`（协议 v1）实现。支持文字、图片、文件、审批卡、按钮、输入状态，出站帧带每台设备自己的序号，断线重连后补发。账号绑定之外的路由、重试和审批逻辑都由 PA 通道网关处理。

实现时的取舍和协议没写清的地方见 [协议落地说明](docs/protocol-notes.md)。

## Hub 文件

已配对设备还可经 pa-remote 访问 `/pa-app/files/hub/<请求 ID>`，POST 创建或恢复、PUT 分块、DELETE 取消。普通附件下载支持单个不超过 256 KiB 的 Range。`device.inbox` 默认保存在本通道状态目录下的 `inbox/device.inbox`，可用 `PA_HUB_INBOX` 覆盖收件根目录。收件箱不自动发消息。`pa.chat` 上传完成后按已有设备附件协议发信。

## 安装和配置

需要 Node.js 24.9+，以及已启用 `paImGateway` 和 `webServer` 服务的 DSH `pa` profile。在本目录安装依赖并添加插件。

```sh
npm ci --ignore-scripts
dsh plugin --profile pa add "$PWD"
```

数据根目录依次取插件配置的 `dataDir`、环境变量 `PA_DATA_DIR`、DSH 主目录下的 `pa`。DSH 主目录取非空的 `DSH_HOME`，否则用 `~/.dsh`。状态放在 `<数据根目录>/pa-imgateway/app/`：

- `app.sqlite` 保存设备（只存令牌的 SHA-256）、每台设备的出站帧序列、配对码和文件索引。
- `files/` 保存手机上传的文件和发给手机的附件，默认保留 30 天。

这个通道不需要平台凭证，`config.json` 可以不写。需要时可以在同一目录放一份：

```json
{
  "publicUrl": "https://pa-host.example.ts.net",
  "agentName": "猫猫",
  "avatarPath": "/path/to/avatar.png"
}
```

- `publicUrl`：手机访问主机用的 https 基址，用来画配对二维码。不写时 `pa-app-pair` 需要 `--host`。
- `agentName`：App 顶部显示的名字，默认「猫猫」，和 pa-ui 的默认名一致。
- `avatarPath`：头像图片（PNG、GIF、JPEG 或 WebP）。默认读 pa-ui 存的 `<数据根目录>/avatars/idle`。
- 另有 `maxUploadBytes`（默认 50 MiB）、`ackTimeoutMs`（10 秒）、`pairTtlMs`（5 分钟）、`fileRetentionDays`（30 天）等，一般不用改。

检查配置、头像和网关绑定：

```sh
npm run doctor -- --data-dir "${PA_DATA_DIR-${DSH_HOME:-$HOME/.dsh}/pa}"
```

## 配对

PA 启动后，在主机上生成一次性配对码。码 8 位，5 分钟内有效，只能用一次。

```sh
npm run pair -- --host https://pa-host.example.ts.net
```

命令打印配对码和一张终端二维码，内容是 `pa-app://pair?host=<基址>&code=<配对码>`。用 App 扫码，或手动输入基址和配对码。App 拿到设备令牌后存进系统安全存储，主机只留令牌的哈希。

配对成功的手机会直接登记为网关里的主人（`app / local / <设备ID>`），不需要再跑 `pa-imgateway pair`。配对后它立刻成为可投递的目标；有多个通道时，网关优先投给最近说过话的那个。

```sh
npm run pair -- list              # 列出已配对的手机
npm run pair -- revoke <设备ID>    # 解除配对，几秒内断开它的连接，并解除网关绑定
```

同一台手机重新配对会换新令牌，旧令牌立即失效。

## 用 Tailscale 让手机连上

DSH 网页服务默认只监听本机。用 `tailscale serve` 把 tailnet 里的 https 转到它，手机装上 Tailscale 即可访问，不用开公网端口。假设 DSH 网页服务在 `127.0.0.1:3080`：

```sh
tailscale serve --bg --set-path /pa-app http://127.0.0.1:3080/pa-app
tailscale serve status
```

这样只把 `/pa-app/` 下的接口放进 tailnet，DSH 网页本身不对外。不同 Tailscale 版本的参数写法略有差别，以 `tailscale serve --help` 为准，配好后可以在手机浏览器打开 `<基址>/pa-app/avatar`，看到 401 就说明转发通了。`tailscale serve status` 会显示形如 `https://pa-host.example.ts.net` 的地址，把它写进 `publicUrl` 或配对时的 `--host`。WebSocket 升级会被 Tailscale 正常转发。

如果整套 DSH 网页也想在手机上用，可以改成转发整个站点：`tailscale serve --bg http://127.0.0.1:3080`。

配对接口不需要令牌，只靠配对码保护，错 10 次后会限流一分钟。不要把这些接口直接暴露到公网。

## 运行情况

- 有手机在线时通道报告「已连接」；配了手机但都不在线时报告「正在重连」，网关会直接改走飞书等其他通道；还没配对时报告「需要登录」并提示运行 `pa-app-pair`。手机连上后网关会立刻重投排队的消息。
- 网关调用 `send()` 时手机不在线，立刻返回 `network`；在线就写帧，10 秒内收到 App 的 `ack` 算送达，否则撤回这一帧（以后不再补发）并返回 `network`，由网关改走其他通道。所以手机刚好在确认前断网时，同一条消息可能同时出现在 App 和飞书里。
- 出站帧带每台设备自己的递增 `seq`，持久化到 SQLite。App 重连时用 `hello.lastSeq` 拉取之后的帧，`ack` 是累计确认，确认过的帧随即删除。
- 入站消息在网关收下后才回 `accepted`。网关拒收时 App 需要在重连后用同一个 `clientId` 重发，主机按 `clientId` 去重。
- 审批卡点按钮后主机发 `approval-state`。审批在其他通道用文字处理时 App 收不到结束状态，见协议落地说明。
- WebSocket 用 [`ws`](https://github.com/websockets/ws)：它已是 pa-ui 的依赖，帧掩码、分片、关闭握手、UTF-8 校验和单帧大小上限（这里设 1 MiB）都现成可靠，比手写 RFC 6455 服务端少很多出错的地方。终端二维码用没有其他依赖的 `qrcode-terminal`。

## 已知不足

- 还没在真实 DSH 进程和真实手机上跑过：插件加载、`webServer.registerUpgrade` 的真实行为、Tailscale 转发 WebSocket 都只在测试替身上验证过。
- 绑定主人是直接写网关的 SQLite 表，网关表结构变了需要跟着改。
- 多台手机时，一条消息只投给网关选中的那一台，不会同步到其他手机。
- `status` 帧里的 `activity` 没有数据来源，目前只发 `typing`。
- 配对限流是全局的，不分来源。

## 验证

运行 `npm test` 和 `npm run typecheck`。测试用进程内的假网页服务（真实 HTTP 服务器，按 DSH 的精确、前缀和升级路由规则分发）和真实 WebSocket 客户端扮演手机，覆盖帧校验、鉴权和关闭码、补发和累计确认、send 的离线、确认、超时路径、配对（有效、过期、重复使用）、文件上传下载的权限、`pa-app-pair` 命令行。网关一致性套件和一组真实网关联调测试默认从相邻的 `../gateway` 源码加载，一致性套件也可以用 `PA_CONFORMANCE_SUITE` 指定入口文件；找不到时显示跳过原因，其他测试照常运行。

## 许可

MIT，见 [LICENSE](LICENSE)。

## 连接诊断

握手超时及读取助手信息暂时失败以 1013 关闭，请保留配对重试。4401 用于未鉴权和撤权，4409 保持新连接取代旧连接的规则。可选的 hello.client 在认证后登记运行时、应用版本和有限的断网事件。主机的 app_connection 和 app_link_event 只记录时间和固定诊断字段。客户端重连时清理超过 14 天的记录，删除设备和更新令牌会同步清空关联记录。

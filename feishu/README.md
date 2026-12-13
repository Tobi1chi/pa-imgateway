<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway-feishu

**面向 DeepSeek Harness PA 的飞书 / Lark 通道适配器（`@pa-imgateway/feishu`）**

**简体中文** · [English](README.en.md)

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Optional_Adapter-0E8A16?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[文档总览](https://github.com/Tobi1chi/DSH-OpenPA) · [发行组装](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.md) · [模块文档](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway-feishu.md)

</div>

---

为 PA 接入飞书 / Lark 机器人，支持收发文本、图片、语音和文件，支持群聊 @、引用或话题回复，并将审批按钮交给 PA 处理。DeepSeek Harness（DSH）加载插件后，由 `paImGateway` 服务统一管理通道、主人配对与消息路由。

## 安装与配置

需要 **Node.js >= 24.9**、**DSH `0.2.2-rc.5`** 及已加载的 `paImGateway` 宿主插件。在本仓库目录执行：

```sh
npm install --ignore-scripts
npm run build
dsh plugin --profile pa add "$PWD"
dsh --profile pa --dump-config
dsh --profile pa
```

在 `$PA_DATA_DIR/pa-imgateway/feishu/config.json` 填写应用凭证（未设置 `PA_DATA_DIR` 时，DSH bundle 使用当前 `DSH_HOME` 下的 `pa` 目录）。缺配置时通道状态会提示缺失项，补全配置并重启 DSH 即可：

```json
{
  "appId": "cli_填写你的应用ID",
  "appSecret": "填写你的应用Secret",
  "domain": "feishu"
}
```

保存后将文件权限设为 `0600`。私聊机器人获取配对码后，在同一 PA 数据目录运行 `pa-imgateway pair <配对码>` 完成绑定。建应用、开权限与真机验收步骤见 [设置清单](docs/setup-checklist.md)。

## 应用权限

在飞书开发者后台「权限管理」开通所需的应用身份权限，并「创建版本并发布」。下表依据飞书官方文档：

| 级别 | 开通建议与用途 | 对应官方文档 |
| --- | --- | --- |
| 必需 | `im:message.p2p_msg:readonly`，接收私聊和配对消息。也可用 `im:message.p2p_msg`。 | [接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) |
| 必需 | `im:message:send_as_bot`，以机器人身份发送和回复。也可用 `im:message` 或历史权限 `im:message:send`，三选一。 | [发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create) · [回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply) |
| 接收入站附件必需 | `im:message:readonly`，下载消息中的图片、文件和语音。也可用 `im:message.history:readonly` 或 `im:message`，三选一。 | [获取消息中的资源文件](https://open.feishu.cn/document/server-docs/im-v1/message/get-2) |
| 发送附件必需 | `im:resource`，上传图片和文件。也可用 `im:resource:upload`。 | [上传图片](https://open.feishu.cn/document/server-docs/im-v1/image/create) · [上传文件](https://open.feishu.cn/document/server-docs/im-v1/file/create) |
| 可选 | `im:message.group_at_msg:readonly`，接收群里 @ 机器人的消息。也可用 `im:message.group_at_msg`。 | [接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) |
| 可省略 | 编辑文本和更新卡片已由推荐的 `im:message:send_as_bot` 覆盖，可省略 `im:message:update`。编辑接口也接受 `im:message`。 | [编辑消息](https://open.feishu.cn/document/server-docs/im-v1/message/update) · [更新卡片](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch) |
| 可选 | `im:message.reactions:write_only`，添加和删除“正在想”表情。也可用 `im:message`。 | [添加表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create) · [删除表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/delete) |
| 可选 | `im:message.urgent`，启用审批的应用内加急。也可用历史权限 `im:message.urgent:app_send`。 | [发送应用内加急](https://open.feishu.cn/document/server-docs/im-v1/buzz-messages/urgent_app) |
| 无需 scope | 获取机器人的 Open ID。应用须启用机器人能力并发布。 | [获取机器人信息](https://open.feishu.cn/document/ukTMukTMukTM/uAjMxEjLwITMx4CMyETM) |

缺权限时，`pa-imgateway status` 会在「已连接」旁显示推荐的权限名，该操作成功后自动清除提示。缺下载权限时，PA 也会收到开通指引，版本发布后需重发原附件消息。DSH 日志只记录失败的操作名、飞书错误码与 HTTP 状态或网络错误码，省略请求内容、凭证及飞书返回的原始说明。

## 可选配置

| 字段 | 作用与默认值 |
| --- | --- |
| `domain` | 缺省 `feishu`。国际版填 `lark`；接本地假服务器可填自定义 HTTP(S) base URL。 |
| `account` | 账号名，缺省为 App ID。它会进入去重 ID 和发送记录，同一应用应保持稳定。 |
| `render` | 缺省 `auto`：短纯文本用气泡，Markdown、通知、审批和按钮用卡片。`card` 强制用卡片，`text` 优先用气泡；带按钮或 `partial: true` 的消息始终用卡片。 |
| `threads` | 缺省 `quote`；`thread` 将有引用目标的回复发进话题。宿主也可逐条指定 `inThread`。 |
| `typingEmoji` | 缺省 `Typing`，给会话最近一条交给宿主的用户消息加表情，发出回复或满 60 秒后移除；填 `false` 关闭。 |
| `card.style` | `detail`（缺省）显示完整审批字段和灰色超时说明；`compact` 将审批细节收入默认收起的面板，保留一行摘要和操作按钮。 |
| `urgent` | 缺省 `off`；`app` 启用审批消息的应用内加急（有直接用户 Open ID、已知私聊对象或当前群聊引用对象时尝试加急）。 |
| `maxDownloadBytes` | 每个入站附件的本地上限，缺省 100 MB（104,857,600 字节）；飞书另有平台上限。 |
| `rateLimits.conversationQps` / `rateLimits.appQps` | 消息发送速率，缺省单会话每秒 5 条、应用每秒 50 条；飞书返回限流时会给宿主等待时间。 |

8 张示例卡片的使用场景、样式和预览步骤见 [卡片示例](examples/cards/README.md)，`npm run cards` 可从渲染函数重新生成。回复卡片无标题栏，通知可带轻标题，审批按钮等宽并排；飞书客户端 7.20 起支持卡片 JSON 2.0。

长消息优先在段落、行和代码块边界拆分，按钮附在最后一个文字分片，附件逐个跟在后面。适配器公布的 `maxTextLength` 为每片正文 6,000 个 UTF-16 代码单元；序列化后另设气泡 140,000 字节、卡片 27,000 字节上限，以给飞书约 150 KB 与 30 KB 的请求上限留出余量。参考：[发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US) · [卡片 JSON 2.0](https://open.feishu.cn/document/feishu-cards/card-json-v2-breaking-changes-release-notes?lang=en-US)

## 可靠性与传输机制

- **入站队列**：SDK 回调先将事件提交到 `feishu.sqlite` 的 WAL 队列，再向飞书确认（写入失败返回 500 以便平台重推）。按钮落盘后即显示“收到”，业务结果随后由 PA 回报。接口第 6 节的“宿主 resolve 后确认”在此由本地持久队列接管重试责任，以满足飞书约 3 秒的确认期限。worker 按会话顺序下载附件并交给宿主，宿主失败则后台重试并支持重启继续；单会话失败不阻塞其他会话。宿主成功后去重记录至少保留 7 天；若进程在宿主成功后、更新队列前崩溃，宿主可能再次收到同一 ID。参考：[Node.js SDK 收事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/server-side-sdk/nodejs-sdk/handling-events) · [回调概述](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/callback-overview)
- **出站幂等**：同一个 `key` 代表同一条逻辑消息。队列记录各分片的发送意图、上传凭证与消息 ID，重复提交沿用原内容并仅续发未完成分片。服务器可能已发出时返回 `unknown`，1 小时内保留原 `key` 沿用飞书 UUID 重试；超过期限仍无法确认时请先在会话内核对（适配器保留未知记录）。明确建连失败返回 `network`。参考：[发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US)
- **复用连接断开重发**：若 Node 已将连接标记为复用（[`request.reusedSocket`](https://nodejs.org/download/release/latest-v24.x/docs/api/http.html#requestreusedsocket)），且在收到响应前遇到连接重置或挂断，白名单内的请求会用独立的新连接立即重发一次；重发失败沿用错误映射，发送意图仍受原 1 小时去重窗口约束。超时、限流、业务错误、已收到响应、首次建连失败和停机后的请求走原有处理。
- **重发白名单**：GET 和取令牌可重复调用；发送和回复沿用原 UUID，编辑重送同一份完整内容；上传重新编码 multipart（最多多存一份用户不可见素材）；同一机器人对同一消息添加同一表情可重发，重发删除时表情已不存在算成功。应用内加急、无 UUID 的发送或回复及其他写请求均只尝试一次。
- **附件处理**：纯图片、文件、语音和视频用空正文交给宿主（便于纯语音直接使用转写），下载失败则在正文说明原因。发送前检查并上传所有未上传附件后再发布正文；文件无法读取或超限返回 `unsupported`，上传网络故障可安全重试。大小提示按 1 MB = 1,048,576 字节、1 KB = 1,024 字节换算，不足 1 MB 用 KB 显示到一位小数并省略末尾 `.0`。
- **传输超时**：普通接口默认 5 秒。上传、下载及等待服务器响应期间通过 `timeouts.stallMs`（默认 30 秒，可在创建适配器时传入或写入 DSH 的 `pa-imgateway-feishu` 插件配置）检测连接停滞（依据 Node socket 读写与写队列排空情况）。每次传输另有总上限，取 stall 时间与「60 秒 + 每 MiB 10 秒」的较大值（大小向上取整，下载取响应声明长度，缺省取本地下载上限）。下载停滞最多再试一次；上传停滞返回 `network`，正文尚未发送。
- **慢下载提示**：附件下载约 1 秒后给原消息加“正在想”表情（适用私聊和 @ 机器人的群消息），交付后发出回复或满 60 秒时移除（`typingEmoji: false` 可关闭）。语音缺扩展名补 `.ogg`，图片按类型补扩展名。
- **磁盘与清理**：附件存于 `files/<队列序号>/`。每小时清理成功交付满 7 天的附件目录及去重记录，未交付附件继续保留。停机中断下载会清理临时文件，启动时清理遗留 `.partial` 文件。迁移时需带上整个数据目录；同一应用和数据目录只运行一个适配器实例。

## 已知限制

- **流式回复**：先以 `partial: true` 发送可编辑卡片，中间更新同样标 `partial: true`，最后一次编辑省略该字段或传 `false`。当前通过卡片 PATCH 更新（单条消息每秒最多 5 次，待发中间态合并且定稿优先）；编辑结果未知时等待约 1 秒和 2 秒用最新待发内容重试，连续失败仍可发起后续编辑。CardKit 流式接口尚未实现；普通文本与富文本最多编辑 20 次且受飞书期限限制。参考：[更新已发送的消息卡片](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch) · [编辑消息](https://open.feishu.cn/document/server-docs/im-v1/message/update)
- **富媒体占位**：表情包、位置、名片和合并转发显示文字占位；Markdown 外链图显示图片说明，超出前 5 张的表格转为代码块；下载的语音保持原始 Ogg/Opus 音频。
- **顺序下载**：附件在当前会话交付顺序中下载，同会话后续消息需等待完成，其他会话不受影响。当前未实现 1 GB 分块下载、独立后台下载或断点续传，中断后重启从头下载。
- **验证范围**：假服务器已验证真实 SDK 的 WebSocket 与 HTTP 行为，真 DSH 集成测试使用独立假飞书和假模型；真实飞书与 Lark 租户及移动端卡片效果仍需按[设置清单](docs/setup-checklist.md)验收。

## 开发与测试

```sh
npm run typecheck
npm run build
npm test
node --test test/render.test.ts
```

- `npm test` 运行假飞书与卡片测试；HTTP/HTTPS 连接测试使用 `openssl` 生成一次性自签证书，仅由测试进程信任。若旁边存在 `../gateway/packages/conformance`，还会自动运行宿主通用一致性套件。
- `npm run test:integration` 启动真 DSH `0.2.2-rc.5` 与真实宿主及飞书插件（需先构建本包与宿主的 `@pa-imgateway/dsh`）。默认读取 `../gateway`，可用 `PA_TEST_HOST` 指定已构建宿主快照，用 `PA_TEST_DSH_NODE_MODULES` 指定 DSH 的 `node_modules` 目录。每次运行在 `.tmp/` 使用独立 DSH 和 PA 数据目录，飞书与模型请求均指向回环地址。

## 许可

MIT，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

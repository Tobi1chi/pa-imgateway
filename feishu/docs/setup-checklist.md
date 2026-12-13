# 飞书 / Lark 上线前清单

下列后台操作和权限来自飞书官方文档。配置后请用自己的测试租户逐项验收。仓库的自动化测试只连接假服务器。

## 建应用并配置权限

- [ ] 登录飞书或 Lark 对应的开发者后台，创建**企业自建应用**。在「添加应用能力」开启**机器人**，到「凭证与基础信息」取得 App ID 和 App Secret。[应用机器人概述](https://open.feishu.cn/document/client-docs/bot-v3/bot-overview)
- [ ] 在「权限管理」申请应用身份（tenant access token）权限。必需项覆盖私聊收发和附件，按实际用到的功能申请可选项。[交互卡片机器人入门](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/quick-start) · [权限名称和用途](https://open.feishu.cn/document/develop-robots/add-bot-to-external-group?lang=zh-CN)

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

卡片按钮用下文的**回调订阅**。

## 接上长连接并配对

- [ ] 安装宿主和本包。创建 `$PA_DATA_DIR/pa-imgateway/feishu/config.json`，填写 `appId` 和 `appSecret`。国际版加 `"domain": "lark"`。保存后执行 `chmod 600 "$PA_DATA_DIR/pa-imgateway/feishu/config.json"`。启动 DSH 并保持进程运行。若后台保存订阅时提示「应用未建立长连接」，先核对通道状态和出站网络。[Node.js SDK 事件接收说明](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/server-side-sdk/nodejs-sdk/handling-events)
- [ ] 在「事件与回调 → 事件配置」选择**使用长连接接收事件**，添加「接收消息」`im.message.receive_v1`。撤回和表情事件可以省略。
- [ ] 在「事件与回调 → 回调配置」选择**使用长连接接收回调**，添加「卡片回传交互」`card.action.trigger`。选新版，卡片的回传值是对象。[回调概述](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/callback-overview) · [配置卡片交互](https://open.feishu.cn/document/feishu-cards/configuring-card-interactions)
- [ ] 在「版本管理与发布」创建版本，确认**可用范围**包括自己和测试成员，提交并发布。改权限或订阅后再发布一版。测试群里把机器人添加为成员。[事件与卡片常见问题](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/event-card-faq)
- [ ] 查看 `pa-imgateway status`，确认飞书是 `connected`。若显示 `needs-login`，核对当前版本的凭证、机器人启用状态和长连接选项。若补配或改配，重启 DSH。
- [ ] 若已连接但状态显示「缺少权限」，按提示在「权限管理」开通权限，然后「创建版本并发布」。下载权限补齐后，请重发那条含附件的消息。重发后下载成功会清掉该项状态提示。
- [ ] 在飞书客户端主动给机器人发一条私聊。拿到配对码后，在 PA 机器上执行 `pa-imgateway pair <配对码>`，再用 `pa-imgateway bindings` 确认绑定。CLI 必须指向运行 DSH 的同一 PA 数据目录。

## 真机验收

以下项目尚未在真实飞书或 Lark 租户执行。建议准备一个测试私聊、一个普通群和一个支持话题的群。

- [ ] **文本**。私聊发中文、表情、代码和多段 Markdown。确认普通问答、卡片排版及长消息分片顺序。
- [ ] **图片**。发一张图片和含内嵌图的富文本，让 PA 再回一张。确认图可打开且内嵌图能下载。
- [ ] **语音**。在手机客户端发送语音。确认 PA 收到可播放的 Ogg/Opus 文件。飞书提供的文件名缺少扩展名时，检查落盘文件是否补了 `.ogg`。随后让 PA 发一条 Opus 语音并试听。
- [ ] **文件**。双向传一份文件，检查名称、内容和大小。另传超过配置上限的附件，确认仍收到正文与提示。
- [ ] **大文件**。收发一份约 30 MB 的文件，必要时限制网络速率，让传输超过 5 秒，仍能完整收发。下载超过约 1 秒时检查原消息的“正在想”表情，确认回复后移除。再收一份 100,000,000 字节的文件，核对长度。临时调低本地上限并重发，检查提示中的文件名、实际长度（平台已提供时）和配置上限。
- [ ] **群 @**。先 @ 机器人并附正文，确认回复。再发一条未 @ 的群消息，确认宿主按群聊策略保持安静。
- [ ] **话题**。分别测试引文回复与 `threads: "thread"`，确认飞书把后者显示在适当的话题中。
- [ ] **按钮**。点击审批按钮，先看见“收到”，再核对 PA 的结果。重复点击已处理的审批，确认宿主按原审批状态处理。
- [ ] **审批卡片**。检查批准与拒绝样式、正文、按钮间距和决定后的状态；若开启应用内加急，测试私聊目标实际是否收到通知。
- [ ] **流式回复**。让 PA 输出较长回复，确认同一张卡片逐步更新，最后看到完整结果。
- [ ] **断网恢复**。在测试设备短暂断网，确认进入 `reconnecting`，恢复后重新接收；检查断网前已确认但尚未交付的任务是否继续。
- [ ] **限流**。测试群短时触发多条发送，确认同会话有序；若真实平台返回限流，核对等待后续发与重复 key 的去重。
- [ ] **撤回被引用消息**。在 PA 回复前撤回引用目标，确认 PA 改发普通消息。
- [ ] **手机端观感**。在飞书客户端 7.20 或更新版本查看八个示例对应的场景，确认暗色模式、长按钮、窄屏换行和审批状态可读。[卡片 JSON 2.0 兼容性](https://open.feishu.cn/document/feishu-cards/card-json-v2-breaking-changes-release-notes?lang=en-US)

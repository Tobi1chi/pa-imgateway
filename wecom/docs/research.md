# 企业微信接入调研（一页结论）

访问日期：2026-11-29。只读了公开文档和官方 SDK 包，没有注册或登录任何账号。

## 结论

**用「智能机器人 · 长连接」。** PA 主机没有公网 IP，只有这条路不需要回调地址。个人可以注册“团队形态”并创建智能机器人（官方帮助中心写明）；团队形态能否开长连接模式，官方没有单独说明，要真机确认（见 [device-test.md](device-test.md) 第 2 步）。

| | 智能机器人 · 长连接（采用） | 自建应用 · 回调 |
|---|---|---|
| 网络 | 本机向外连 WebSocket，无需公网 IP | 必须提供公网回调 URL；调接口还受来源 IP 限制（错误码 60020，具体配置条件未向官方核实） |
| 收消息 | 单聊：文字、图片、图文、语音（只给转写）、文件、视频；群：只收 @ 机器人的 | 成员发给应用的消息，加密 XML，5 秒内响应，最多重试 3 次 |
| 流式回复 | 支持 | 无 |
| 按钮卡片 | 点击后 5 秒内可原地更新 | 需配回调；之后 72 小时内可更新一次 |
| 主动推送 | 用户先在该会话给机器人发过消息 | 可见范围内成员可直接发；每成员 30 条/分钟、1000 条/小时 |

## 账号能不能用

- 个人或小团队可在注册页点「个人组建团队」，微信扫码完成；一个账号最多建 5 个；团队形态“支持企业形态的全部功能”，并**支持创建智能机器人**（工作台 → 智能机器人 → 创建）。〔帮助 21059〕
- 谁能自建长连接机器人由管理员控制（管理后台 → 智能机器人 → 权限管理 →「API 模式管理」）；没权限的成员看不到 Bot ID / Secret。个人团队的创建者就是管理员，**推断**可以自己开通。〔帮助 21669〕
- 只有可见范围内的成员能用机器人；创建者不是超级管理员时，拿到的是加密 userid（对本适配器无影响）。〔开发智能机器人教程〕
- 官方只说“成员可用”。**个人微信好友能否直接和机器人聊，没找到支持的说法**，按“要在企业微信 App 里聊”准备。
- 未认证团队只能改一次团队名。费用：未见机器人收费说明（未核实）。

## 协议要点〔101463 / 100719 / 101027 / 101032 / 90313〕

- 地址 `wss://openws.work.weixin.qq.com`，用 BotID + 长连接 Secret 订阅，建议 30 秒心跳。
- **一个机器人只能有一条连接**，新连接会把旧的踢掉。订阅有频率保护。
- **没有收件确认**：消息推过来就算数，所以适配器自己先落库再处理。断线期间的消息是否补推，文档没写。
- 回复：用消息回调的编号，24 小时内。流式消息 10 分钟内必须结束，内容 ≤20480 字节；长连接下流式不能和卡片合在一条里。
- 主动推送：只要求用户先发过消息，**官方没写过期时间**。因此接口里如实声明为 `unknown`。
- 欢迎语、卡片更新：事件后 5 秒内。
- 频率：回复加推送，每会话 30 条/分钟、1000 条/小时；上传素材每机器人 30 次/分钟、1000 次/小时。超限和“没聊过天”是同一个错误码 846607。
- 媒体：收到的文件 ≤100MB，下载地址 5 分钟有效，逐文件 AES-256-CBC 加密。发送要先分片上传：图片 png/jpg/gif ≤10MB、语音仅 amr ≤2MB、视频 mp4 ≤10MB、文件 ≤20MB；media_id 3 天有效。
- 发消息没有平台幂等号，“发出但没收到回执”只能当结果不明。

## 官方 SDK

`@wecom/aibot-node-sdk` 1.0.7，MIT（`package.json` 与 README 声明；仓库里没有单独的 LICENSE 文件）。纯 JS，依赖 axios、eventemitter3、ws。采用，但绕开几个问题：回执超时固定 5 秒（超过会出现迟到回执，见仓库 issue 27）；卡片点击事件的类型定义与实际数据不符（issue 22）；默认重连 10 次后放弃；默认日志会打出消息正文；下载无大小限制。

## 没查实的

1. 个人团队能否开启长连接模式并拿到 Secret。
2. 长连接下能否下发按钮卡片。卡片文档〔101032〕写着“机器人设置了回调 URL 时才能下发按钮交互卡片”，而长连接文档又给了按钮点击和更新的示例。适配器在卡片被拒时会改成“回复数字”。
3. 主动推送是否有隐含时限；断线期间消息是否补推；流式刷新帧是否计入 30 条/分钟（本适配器按计入处理）。
4. 按钮样式 1～4 的实际颜色（文档只给了图片）。

## 来源

- 长连接：https://developer.work.weixin.qq.com/document/path/101463 （页面更新 2026-10-10）
- 接收消息：https://developer.work.weixin.qq.com/document/path/100719
- 接收事件：https://developer.work.weixin.qq.com/document/path/101027
- 被动回复：https://developer.work.weixin.qq.com/document/path/101031
- 主动回复：https://developer.work.weixin.qq.com/document/path/101138
- 模板卡片：https://developer.work.weixin.qq.com/document/path/101032
- 全局错误码：https://developer.work.weixin.qq.com/document/path/90313
- 自建应用接收消息：https://developer.work.weixin.qq.com/document/path/90238
- 发送应用消息：https://developer.work.weixin.qq.com/document/path/90236
- 帮助·团队形态（21059）：https://open.work.weixin.qq.com/help2/pc/21059
- 帮助·长连接创建权限（21669）：https://open.work.weixin.qq.com/help2/pc/21669
- 帮助·长连接配置（21661）：https://open.work.weixin.qq.com/help2/pc/21661
- 开发智能机器人教程：https://open.work.weixin.qq.com/spnews?uuid=ooGgQDz7VYBQoJBERbYoLS
- 注册页：https://work.weixin.qq.com/wework_admin/register_wx
- SDK：https://github.com/WecomTeam/aibot-node-sdk ，issue 22、23、27

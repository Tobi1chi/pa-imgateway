# 能不能脱离 OpenClaw 直接对接

核对日期 2026-11-29，上游 `Tencent/openclaw-weixin` commit `ffc7ae1`（3.0.0-beta-1）。

**结论：没有找到禁止条款，官方协议文档已经为“其他宿主”规定了怎么报版本号，所以按协议如实对接。腾讯没有书面承诺支持独立客户端，随时可能拦截。**

## 依据

| 来源 | 内容 | 判断 |
|---|---|---|
| [LICENSE](https://github.com/Tencent/openclaw-weixin/blob/main/LICENSE) | MIT，Copyright 2026 Tencent | 代码可参考改写，保留声明。只管代码，不管服务端使用权 |
| [协议文档](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md) | “面向实现或对接兼容微信后端的开发者”；“其他宿主有自己的版本号时，前三段必须是 openclaw-weixin 的版本，自己的版本放在后缀里”，举例 Hermes 写 `3.0.1/hermes-xxxx` | 最强的依据：官方预期有别的宿主，并给了如实申报的写法 |
| 《微信ClawBot功能使用条款》（[第三方抄录](https://github.com/hao-ji-xing/openclaw-weixin/blob/main/protocol.md)，未找到腾讯公开网页；手机上点“连接”时同意） | 1.2、3.1：连接“自身部署或使用的 AI 服务”，未限定 OpenClaw；4.6：不得绕过、破解技术保护措施；4.7：腾讯可决定可连接的服务类型和收发频率，可提示、拦截、阻断 | 不禁止自建 AI；拦截了就得停 |
| [issue #253](https://github.com/Tencent/openclaw-weixin/issues/253)，问“自己写原生代码对接会不会封号” | 协作者答：由微信安全风控决定，请正当使用，不要规避平台控制 | 没说不允许，也没保证 |
| [issue #265](https://github.com/Tencent/openclaw-weixin/issues/265)，问独立客户端是否允许、App Id 是否专用 | 无人答复 | 未定 |

没能核对：条款的腾讯原始页面（只有第三方抄录）；服务端对独立客户端的实际策略。

## 身份字段怎么填

| 字段 | 填什么 | 说明 |
|---|---|---|
| `channel_version`、`plugin_version` | `3.0.0/pa-weixin-0.1.0` | 按协议文档“其他宿主”的格式：前三段是所实现的协议版本，后缀是我们自己 |
| `bot_agent` | `PA-Weixin/0.1.0 DSH/0.2.2-rc.5` | 不写 `OpenClaw`；清洗后为空时回退到 `PA-Weixin`，也不回退到 `OpenClaw` |
| `iLink-App-Id` | `bot` | 协议文档给的固定值，没有其他可申请的值。是否专属官方插件未获答复（#265），**需用户知情** |
| `iLink-App-ClientVersion` | `196608`（3.0.0） | 与 `channel_version` 前三段一致 |
| `client_id` 前缀 | `pa-weixin-` | 不用 `openclaw-weixin` |
| `User-Agent` | 不设 | 不伪造 |

## 不做的事

不换出口 IP、不改 TLS 指纹、不清空游标换推送权限、不自发保活消息、不循环重扫换号、不伪造用户消息。
微信提示“运行环境存在风险”（[#341](https://github.com/Tencent/openclaw-weixin/issues/341)、[#367](https://github.com/Tencent/openclaw-weixin/issues/367)）时停下来告诉用户。

## 如果以后不允许了

1. OpenClaw 旁路进程：本机跑官方 OpenClaw + 官方插件，PA 作为它背后的 agent，用 OpenClaw 的公开接口收发。多一个常驻进程，但客户端就是官方的。
2. 微信改走企业微信或飞书。

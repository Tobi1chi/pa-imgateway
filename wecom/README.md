<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway-wecom

**面向 DeepSeek Harness PA 的企业微信智能机器人长连接通道适配器（`@pa-imgateway/wecom`）**

**简体中文** · [English](README.en.md)

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Mock_Verified-D97706?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[文档总览](https://github.com/Tobi1chi/DSH-OpenPA) · [发行组装](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.md) · [模块文档](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway-wecom.md)

</div>

---

`@pa-imgateway/wecom` 将企业微信智能机器人接入 PA 通道网关。机器人通过 WebSocket 长连接接收单聊与群聊 `@` 消息，支持 Markdown、附件、流式回复、主动推送与审批按钮；配对、审批权限与回复内容由网关决定。

> [!WARNING]
> **当前仅在模拟企业微信服务端（假企微）上验证通过，尚未完成真实企业微信真机验证。** 相关文档：[真机清单](docs/device-test.md) · [接入调研](docs/research.md) · [交付报告](docs/delivery.md)

## 安装与配置

需要 **Node.js >= 24.9**，以 **DSH `0.2.2-rc.5`** 为目标环境。

```sh
npm ci --ignore-scripts
npm run build
node lib/bin/pa-wecom.js init
```

`init` 会打印配置文件的实际路径：默认 `$PA_DATA_DIR/pa-imgateway/wecom/config.json`，未设置 `PA_DATA_DIR` 时使用 `$DSH_HOME/pa-imgateway/wecom/config.json`，再回退至 `~/.dsh/pa-imgateway/wecom/config.json`（所有 CLI 命令均支持 `--data-dir /你的目录`）。建议将文件权限设为 `0600`。

在企业微信管理后台找到智能机器人并开启长连接模式，将 Bot ID 与 Secret 填入 `config.json` 的 `botId` 和 `secret`（参见[企微长连接协议](https://developer.work.weixin.qq.com/document/path/101463)）：

- 群聊可填写 `botName`，用于剥离消息开头的 `@` 提及。
- 将 `welcome` 设为空字符串可关闭欢迎语。
- 将 `buttons` 设为 `"text"` 时，用数字选项代替模板卡片。

配置完成后可运行连通性检查或本地试用：

```sh
node lib/bin/pa-wecom.js check
node lib/bin/pa-wecom.js try
```

| `check` 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1` | 配置有误 |
| `2` | 凭证有误 |
| `3` | 未开启长连接模式 |
| `4` | 收到顶下线事件 |
| `5` | 网络或订阅失败 |

同一个 Bot ID 同时仅允许一条连接，运行 `check` 或 `try` 前请先停掉使用同一机器人的 PA 实例。`try` 会在本次运行中绑定第一个发消息的人：普通消息回声返回，发送「按钮」「流式」「长文」「图片」「文件」「推送」或「慢」可测试对应能力（「推送」等待 20 秒），终端显示来信，按 `Ctrl-C` 退出。

### 加入 DSH

先在本目录构建，再将目录添加到与通道网关相同的 profile（示例名为 `pa`）。命令会将插件以软链方式写入 `dsh.profile.bundles`，之后请勿移动本目录：

```sh
dsh plugin --profile pa add /绝对路径/pa-imgateway/wecom
```

网关提供 `paImGateway` 后插件才会读取配置并注册通道。如需单独指定数据路径，请在 profile 的 `cordis.patch.yml` 中为 `pa-imgateway-wecom` 设置 `config.dataDir`。配置缺项会在网关状态中提示。

## 收发行为与接口扩展

### 收发机制

- **会话标识与入站**：单聊使用 `single:<userid>`，群聊使用 `group:<chatid>`。入站消息先写入 SQLite，同会话按收到顺序投递；网关暂时不可用时继续重试并支持重启补投。处理完的消息正文从收件箱清除，排重记录保留至少 7 天。
- **媒体与转写**：媒体下载保存至数据目录 `media/`。图片、文件和视频转为附件，语音使用企微提供的转写；下载超时或超限会在消息中提示重发。素材上传使用官方 SDK，不适合图片或语音格式的内容按普通文件上传。参考：[企微收消息](https://developer.work.weixin.qq.com/document/path/100719)
- **分片与出站幂等**：长文每段最多 6,820 个 UTF-16 代码单元（`text.length`），同时不超过 20,480 个 UTF-8 字节。每个出站 `key` 在对应会话中逐片记账，重试从未发出的分片继续。普通发送超时或写出后断开返回 `unknown`，同 `key` 保留该结果（网关应对同一笔发送使用同一 `key`）。
- **卡片与菜单回退**：卡片支持点击后就地更新，或在 `sink.action` 内调用 `edit`。平台明确拒绝卡片时改发数字菜单（有效 24 小时，选择一次后失效）。参考：[企微事件](https://developer.work.weixin.qq.com/document/path/101027) · [模板卡片](https://developer.work.weixin.qq.com/document/path/101032)
- **高级配置**：可用 `wsUrl` 指向测试服务器，还支持 `typingText`、`timings`、`limits` 与 `maxDownloadBytes`（默认下载上限 100 MiB）。详见 [配置类型](src/config.ts)。

### 网关接口扩展

`createWeComAdapter(options)` 返回 `ChannelAdapter`，`loadConfig(dataDir)` 读取配置，包内自带 TypeScript 类型定义：

- `OutboundMessage.partial?: boolean` 用于流式占位与中间编辑：每次传当前全文，最后一次省略该字段。无法开流时返回 `unsupported`，可用同一个 `key` 直接发送完整答案；流超时后会尝试收尾，后续最终编辑主动推送完整答案。
- `capabilities.editNeedsPartial?: boolean` 为 `true`，通知网关按上述方式结束流。卡片编辑仍依赖点击提供的 5 秒窗口，普通已定稿消息无法就地改写。
- 能力中声明接收 `voice`，但实际仅提供转写文字（写入 `text`），无音频附件。
- 网关一致性测试中“edit 修改原平台消息”一项无法通过：该用例编辑主动推送的普通消息，而企微未提供对应接口。

## 已知限制

- **主动推送窗口**：需对方先在同一会话给机器人发过消息；企微未公开窗口确切时长，且用同一错误码表示窗口关闭与限流，通道依据本地是否见过该会话用户消息来判断。参考：[企微错误码](https://developer.work.weixin.qq.com/document/path/90313)
- **离线与清理**：离线期间未收到的回调及过期无法下载的附件取决于企微是否重推；媒体文件和出站幂等记录目前保留在数据目录，暂无自动清理。
- **回调宽限期**：回调回复超时后仅该回调等待一段宽限时间（最长 `ackTimeoutMs`），迟到回执在原连接单独接收。旧回执挡住从未写出的定稿时，定稿改走主动推送；已写出且结果不明的定稿继续返回 `unknown`，待旧回执到达后再允许以原 stream ID 重试。其他会话收发不受影响。
- **卡片与平台能力**：模板卡片最多显示 6 个选项（发送时分卡，编辑已有卡片保留前 6 个）；卡片或欢迎语回调有短时限，断线期间过期的更新无法补发；群聊附件与语音原文件受企微平台能力限制。

## 开发与验收

```sh
npm run typecheck
npm run build
npm test
npm install --ignore-scripts --prefix ./dsh-runtime @deepseek-ai/dsh@0.2.2-rc.5
npm run test:integration
```

单元测试与集成测试均使用回环地址上的假企微服务器。集成测试启动独立 DSH profile 和假网关（可用 `WECOM_DSH_BIN` 指定已安装的 DSH CLI 入口），使用模拟凭证与本地附件且不加载模型。上游依赖：[企微 Node.js SDK](https://github.com/WecomTeam/aibot-node-sdk)。

## 许可

MIT，见 [LICENSE](LICENSE)。

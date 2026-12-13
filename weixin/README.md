<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway-weixin

**面向 DeepSeek Harness PA 的微信 ClawBot（iLink）直连通道适配器（`@pa-imgateway/weixin`）**

**简体中文** · [English](README.en.md)

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Unverified_on_Device-D97706?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[文档总览](https://github.com/Tobi1chi/DSH-OpenPA) · [发行组装](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.md) · [模块文档](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway-weixin.md)

</div>

---

通过官方 ClawBot（iLink）协议直连微信后端收发消息（无需 OpenClaw），实现通道网关的 `ChannelAdapter` 接口，支持单独试用或作为 DSH 插件运行。

> [!WARNING]
> **没有在真实微信上验证过。** 安装前请先阅读 [合规与接入评估](docs/compliance.md)，安装后请按 [实测清单](docs/real-device-checklist.md) 逐项验证。

## 功能概览

- **扫码登录**：支持终端二维码与 PIN 码，支持本人或他人扫码（他人扫码需先实名）；登录后正在运行的通道自动接上，无需重启。
- **入站消息**：支持文字、图片、语音（微信自带转写置于附件 `transcript`，音频转为 WAV）、文件、视频及引用消息。
- **出站消息**：支持文字（长文自动分条且不拆坏代码块）、图片、文件；语音按文件发送；支持正在输入提示。
- **文本选项交互**：无原生按钮，改用“回复 1 / 2”编号交互；同时存在多个未答问题时顺延编号（3 / 4…），也可引用对应消息回复。
- **连接与账本**：断线自动重连，重启不丢不重；出站带账本，同一 `key` 仅补发未发出部分，并明确返回能否主动发送及失败原因。

## 安装与登录

需要 **Node.js >= 24.9** 与 **DSH `0.2.2-rc.5`**（需先安装通道网关 `pa-imgateway`）。在本仓库目录执行：

```sh
npm ci --ignore-scripts
dsh plugin --profile pa add "$PWD"
```

使用 CLI 扫码登录（`--pin` 主动要求手机显示 PIN 码）：

```sh
PA_DATA_DIR=<数据目录> node bin/pa-weixin.ts login
```

| CLI 子命令（`node bin/pa-weixin.ts`） | 说明 |
| --- | --- |
| `login [--pin]` | 扫码登录（`--pin` 在手机端显示 PIN） |
| `status` | 查看当前通道与登录状态 |
| `logout` | 退出登录 |
| `trial` | 不接入 DSH 的真机试用（运行前需停掉正在运行的通道） |
| `trial --report` | 生成试用报告 |
| `push <文字>` | 主动发送一条测试消息（运行前需停掉正在运行的通道） |

## 配置说明

零配置即可使用。如需调整，在 `<数据目录>/pa-imgateway/weixin/config.json`（权限 `0600`）填写：

| 键 | 默认值 | 说明与调整时机 |
| --- | --- | --- |
| `receiptless` | `"unknown"` | 实测发现“微信不给消息编号但手机收得到”时改为 `"ok"` |
| `maxTextLength` | `2000` | 想减少分条次数（每条均占发送额度）时调大 |
| `windowCooldownMs` | `600000` | 发送窗口关闭后再次尝试的冷却时间（毫秒） |
| `botAgent` | `PA-Weixin/0.1.0 DSH/0.2.2-rc.5` | 如实填写客户端标识 |
| `mediaRetentionDays` | `30` | 收到的附件保留天数，`0` 表示不自动清理 |

完整配置键见 [设计文档](docs/design.md)。登录凭证保存在同目录的 `account.json`（权限 `0600`），**请勿删除**（已有报告显示丢失后可能无法重新绑定）。

## 已知不足

- **主动推送不可靠**：用户停止发言一段时间后微信会拒收。公开报告从 2 分钟到 24 小时不等且无官方数值，能力声明仅标注 `window` 而未写小时数；另有报告称每条用户消息后最多回约 10 条。窗口关闭返回 `window-closed`，用户再发一句话即可恢复。
- **“发送成功”可能为假阳性**：2026 年 8 月以来部分账号返回 `ret:0` 但无消息编号且手机端收不到，因此默认报 `unknown` 而非成功。
- **风控导致无法绑定**：手机提示“运行环境存在风险”时无自助解法，切勿反复扫码。
- **平台能力缺失**：微信机器人不支持群聊、按钮、编辑已发消息，也不支持发送语音条。
- **重复文件解密问题**：微信对重复发送的同一文件可能返回错误密钥（上游 `#193`），解不开时会提示用户改名重发。
- **去重语义未知**：`unknown` 后再用同 `key` 调用 `send` 会重发该条消息；微信是否按 `client_id` 去重未知，因此未声明 `idempotentSend`。
- **短数字误判**：主人在 24 小时内发出恰好为 `"1"`、`"2"` 或选项文字的短回复时，会被视作回答未答完的问题。
- **源码导出限制**：包导出的是 TypeScript 源码，仅支持本地目录 link 方式安装；发布至 npm 前需先编译。

## 测试与报告

```sh
npm test
```

运行真实 DSH 集成测试（假微信后端 + 假网关，不随 `npm test` 执行；加 `DSH_BASE=1` 可同时加载 `dsh-base`）：

```sh
DSH_BIN=<dsh 入口> node --test test/integration/dsh.test.mjs
```

测试结果、未验证项与待决策事项见 [交付报告](reports/delivery.md)。

## 许可

MIT，见 [LICENSE](LICENSE)。第三方（腾讯）代码的 MIT 声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

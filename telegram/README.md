<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway-telegram

**面向 DeepSeek Harness PA 的 Telegram Bot API 长轮询通道适配器（`@pa-imgateway/telegram`）**

**简体中文** · [English](README.en.md)

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Optional_Adapter-0E8A16?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[文档总览](https://github.com/Tobi1chi/DSH-OpenPA) · [发行组装](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.md) · [模块文档](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway-telegram.md)

</div>

---

通过 Telegram Bot API 与 PA 对话，支持文字、图片、语音、文件、群话题和审批按钮，以及输入状态、进度编辑和流式回复。账号绑定、群聊过滤与消息路由由 `pa-imgateway` 统一处理。

## 安装与配置

需要 **Node.js >= 24.9**，以及已启用 `paImGateway` 服务的 DSH `0.2.2-rc.5` `pa` profile。在本仓库目录安装依赖并添加插件：

```sh
npm ci --ignore-scripts
dsh plugin --profile pa add "$PWD"
```

数据根目录按插件配置的 `dataDir` -> 环境变量 `PA_DATA_DIR` -> DSH 主目录下 `pa` 的顺序解析（DSH 主目录取非空 `DSH_HOME`，否则 `~/.dsh`）。若插件配置指定了 `dataDir`，请将 `pa_telegram_data_dir` 设为同一目录：

```sh
pa_telegram_data_dir="${PA_DATA_DIR-${DSH_HOME:-$HOME/.dsh}/pa}"
mkdir -p "$pa_telegram_data_dir/pa-imgateway/telegram"
```

在 `$pa_telegram_data_dir/pa-imgateway/telegram/config.json` 填入 `@BotFather` 发放的 token 与可用代理地址：

```json
{
  "token": "在此填入 BotFather 发放的 token",
  "proxy": "socks5h://127.0.0.1:1080",
  "richMessages": "auto"
}
```

设置文件权限并运行诊断检查：

```sh
chmod 600 "$pa_telegram_data_dir/pa-imgateway/telegram/config.json"
npm run doctor -- --data-dir "$pa_telegram_data_dir"
```

`doctor` 会显示 Bot 的 `@用户名` 与显示名，并检查 webhook、群聊隐私模式及当前生效的代理。启动 PA 通道后，打开 `doctor` 显示的 Bot 私聊，点击「开始」并按提示完成配对。同一个 Bot 同时只能运行一个长轮询实例；PA 启动时会清除已设置的 webhook 并保留待处理消息。

### 代理与富消息选项

| 配置项 | 说明 |
| --- | --- |
| `proxy` | 支持 HTTP、HTTPS、SOCKS5（可带认证），SOCKS 目标域名由代理解析；配置和环境变量也接受 `主机:端口`（按 HTTP 代理处理）。省略或为空时依次读取 `TELEGRAM_PROXY`、`HTTPS_PROXY` / `https_proxy`、`ALL_PROXY` / `all_proxy`，并跳过回环地址与 `NO_PROXY` 匹配主机。填 `"direct"` 强制直连。 |
| `apiRoot` | 可指向自建 Bot API 地址，默认使用 Telegram 官方地址。 |
| `richMessages` | 可选 `auto`（默认）、`always` 或 `off`。`auto` 遇到标题、表格、任务列表时使用富消息，长纯文本按每条最多 4,096 个 UTF-16 码元拆分为普通消息；编辑已有富消息时优先沿用富消息格式。 |

## 运行机制

- **状态与账本**：SQLite 保存收取进度、按钮映射、发送账本和编辑组。同一个 `key` 在所有分片确定尚未发送时采用最新内容；部分送达时仅补发原计划中确定未送达的分片；全部送达时复用原消息 ID。结果返回 `unknown` 时，先到聊天中核对。账本通常保留 14 天，记录超过 10,000 条时优先清理 7 天前的记录。
- **编辑组**：保留 30 天。保留期内编辑第一条消息时可复用或删除后续文字分片；陌生媒体消息也可编辑说明文字，已有后续分片仅能凭本地记录定位。
- **连接复用与超时**：轮询、编辑、按钮回执、输入状态和文件下载复用直连或代理连接（空闲连接最多保留约 30 秒），断开时换新连接重试一次；每条新消息使用独立连接发送。按钮回执和输入状态超时上限分别为 10 秒和 5 秒，并同时受 `requestTimeoutMs` 约束。
- **附件与相册**：入站附件存放在状态目录的 `files/`，当前由使用方管理保留期限。单个附件上限为下载 20 MB、上传 50 MB。传输总超时为 `requestTimeoutMs × 4` 加上按 50 KiB/s 估算的传输时间（极慢传输仍可能超时）。Telegram 整体断线时附件留在队列，恢复后继续下载。相册超出合并窗口或 Telegram 单批 100 条范围时可能拆开投递。
- **消息确认**：在网关处理完成后确认。若进程恰好在处理完成与写入 SQLite 之间退出，同一条入站消息可能重投，消息 ID 保持一致。

## 已知不足

- 尚未在真实 Telegram 与真实代理环境中运行，上线前请按 [真机测试清单](docs/real-device-checklist.md) 逐项验证。
- Telegram 的草稿式打字效果与“停止生成”按钮暂不可用（网关接口尚无对应能力），回复通过编辑同一条消息逐步更新。
- 编辑长内容需要续发新消息且该次发送返回 `unknown` 时，网关重试可能导致多出一条消息。
- 已下载的附件不会自动清理。
- 含标题、表格或任务列表的长内容直接发送时，可能形成单条超过 4,096 字符的富消息。
- 忽略来自其他 bot 的消息；转发来源写入正文前缀。

## 验证与测试

```sh
npm test
npm run typecheck
```

已在 Node `24.9.0` 与 `25.x` 上使用假 Bot API 和回环代理通过上述测试。网关一致性套件默认从相邻的 `../gateway/packages/conformance/src/index.ts` 加载，也可用 `PA_CONFORMANCE_SUITE` 指定入口文件；单独检出本仓库时，缺少套件会打印跳过原因，其余测试照常运行。

远端环境已使用实际 DSH `0.2.2-rc.5` 验证插件安装与加载（假通道网关），并与通道网关开发版联调配对及回复流程（假 Telegram、假模型），覆盖 Node `24.9.0` 与 `25.8.1`，详见 [交付报告](docs/delivery-report.md)。真实 Telegram 客户端的富消息展示、群权限及实际网络链路仍待实测。

## 许可

MIT，见 [LICENSE](LICENSE)。

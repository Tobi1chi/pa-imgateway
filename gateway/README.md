<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway

**面向 DeepSeek Harness 的 PA IM 通道网关、CLI 与适配器一致性测试套件**

**简体中文** · [English](README.en.md)

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Default_Assembly-4150D6?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[文档总览](https://github.com/Tobi1chi/DSH-OpenPA) · [发行组装](https://github.com/Tobi1chi/pa-app) · [模块文档](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway.md)

</div>

---

将飞书、微信、Telegram 或企业微信等通道适配器接入 DeepSeek Harness（DSH），使同一个 PA 能够在各平台收发消息、回复对话并处理工具审批。本仓库提供网关核心、CLI 与适配器一致性测试库；接入真实 IM 平台需另行安装对应适配器。

## 环境要求与包结构

- **运行环境**：Node.js >= 24.9、DeepSeek Harness `0.2.2-rc.5`

| 包路径 | 包名 | 职责 |
| --- | --- | --- |
| `packages/core` | `@pa-imgateway/core` | 可独立使用的 SQLite 网关，实现配对、路由、幂等、审批与回复 |
| `packages/conformance` | `@pa-imgateway/conformance` | 适配器一致性测试库，用法见[适配器一致性测试](packages/conformance/README.md) |
| `packages/dsh` | `@pa-imgateway/dsh` | 提供 Cordis 服务 `paImGateway`、DSH bundle patch 与 `pa-imgateway` CLI |

## 安装与配对

在仓库根目录构建并加载插件：

```sh
npm install --ignore-scripts
npm run build
dsh plugin --profile pa add ./packages/dsh
dsh --profile pa
```

在 PA 的 profile 中同时安装所需的通道适配器，并按各适配器说明填写配置。模块约定的适配器配置路径为 `$PA_DATA_DIR/pa-imgateway/<通道>/config.json`（权限建议设为 `0600`）。缺少配置的适配器可通过 `paImGateway.unavailable(id, detail)` 在状态中说明缺项。

首次私聊 PA 会返回配对码，在运行 PA 的机器上执行卡片给出的配对命令。绑定成功后，网关会接着处理你在有效期内最后发送的那句话。若在工作区直接运行，可用 `node packages/dsh/lib/bin/pa-imgateway.js` 替代 `pa-imgateway`。

```sh
pa-imgateway pair <配对码>
```

### CLI 与数据存储

| 命令 | 用途 |
| --- | --- |
| `pa-imgateway pair <码>` | 完成主人账号配对 |
| `pa-imgateway status` | 查看网关心跳、通道状态、绑定、窗口和队列 |
| `pa-imgateway pairs` | 查看仍在有效期内的配对码 |
| `pa-imgateway bindings` | 查看通道、账号和发送者的绑定关系 |
| `pa-imgateway unbind <通道> <账号> <发送者>` | 解除绑定 |
| `pa-imgateway queue` | 查看待发、发送结果待确认及停止自动重试的消息 |
| `pa-imgateway retry <key>` | 让 host 重试指定消息（结果待确认时，先到平台确认是否已送达） |

CLI 与插件共用 `$PA_DATA_DIR/pa-imgateway/gateway/gateway.sqlite`。未设置 `PA_DATA_DIR` 时，使用 DSH home 下的 `pa` 目录。CLI 的 `--data-dir` 也接受已有 `gateway.sqlite` 的目录，建议将 `PA_DATA_DIR` 设为绝对路径。

通道状态、队列、待配对消息和已接收附件均存放在此目录（目录权限 `0700`，SQLite 使用 WAL 与 5 秒 busy timeout）。一个数据目录运行一个 host，CLI 可从另一个进程操作同一份库。

## 通道行为与工具

### 路由、审批与生命周期

- **触发范围**：默认仅在主人私聊或主人在群里 @ PA 时处理；一个 PA 可绑定多个平台账号。
- **出站路由**：发给主人的新消息默认走最近用过的通道私聊。适配器若声明发送窗口，窗口关闭时会尝试其他通道；临时发不出去的消息留在 SQLite，可通过 CLI 检查和重试。
- **消息工具与输入状态**：主 PA 使用 `im_send` 回复网页或 IM 用户，一轮可调用多次。网页将工具调用显示为 PA 的消息气泡，IM 通道逐条发送完整消息。处理通道来信时会显示正在输入，直到该轮结束。
- **审批应答**：支持点击卡片按钮，或引用卡片回复“同意”“行”“不行”等；待审批只有一条时，单发“同意”“不同意”或“拒绝”也能应答。超时暂不作废，重启会作废尚未答完的审批。
- **网页与 IM 并发审批**：网页和通道均可应答审批，先提交的有效决定算数。DSH rc.5 的网页提示可能留在界面上，直到网页应答或原请求信号取消；晚到的网页应答不会更改工具结果。
- **会话唤醒与总线**：DSH 加载完插件后才投递主人消息。安装 `paAgentmsg` 时，消息和按钮交给它；单独使用网关时，第一条主人消息会唤醒 `pa-main`，初始工作目录为 `$PA_DATA_DIR/workspace`。投递结果不明时沿用原投递端。
- **附件与外部内容**：图片交给 DSH 附件服务；类型或大小超限时模型收到文件路径，复制失败的附件会在正文里说明。语音有转写时会带转写，文件会带路径和 MIME。主人消息按指令处理，适配器接入其他来源时需在各自入口处理外部内容。
- **未知结果与重试**：平台未提供幂等发送且一次发送结果不明确时，默认等待人工确认。`urgent` 和 `delivery.onUnknown: switch` 可尝试其他通道（原通道已发出的那条可能同时可见）。适配器支持幂等发送时，会带原 `key` 在原路重试。
- **数据保留**：定时清理已完成入站正文与附件（默认 30 天）、入站去重 ID（180 天）及已送达出站记录（90 天）；待投递及结果待确认的消息继续留存。日志只记录通道与失败类别。

### `im_send` 工具

`im_send` 仅在配置的主会话可用：

- `text` 为必填正文；`options` 为可点选的回答；`files` 为本机文件路径，相对路径按会话当前工作目录解析。JPEG、PNG、GIF、WebP 作为图片发送，其他格式作为文件发送；文件缺失或路径指向目录时调用返回错误。
- 留空 `to` 会回复本轮最后一条用户来信（网页来信只在网页显示，IM 群聊会引用来信）；本轮无用户来信时走最近用过的 IM 私聊，未绑定通道时只在网页显示。`to` 可以是已绑定的通道 ID、主人发过消息的会话 ID，或 `通道:会话`。网页轮也可通过 `to` 发送 IM，指定目标时省略来信引用。
- `topic` 可将消息和按钮回答关联到同一话题。安装支持 `imSend` 的 `paAgentmsg` 时，网页和 IM 回复都会先登记，IM 发送使用返回的 key、按钮和话题；没有总线时，IM 按钮点击作为用户消息进入主会话。工具会报告网页显示、送达、排队、结果不明或失败，排队消息由网关补发。
- `im_send` 成功后会提示主 PA 可以直接结束本轮。正常结束的轮次若在最后一条用户消息之后只留下正文、没有成功调用 `im_send`，网关会沿用原回复路由提醒主 PA 一次（语音轮和没有新来信的提醒轮除外）。

## 配置项

在 DSH profile 的 patch 中按需覆盖 `pa-imgateway` 配置，以下为可用字段与默认值：

```yaml
- id: pa-imgateway
  config:
    dataDir: !!js process.env.PA_DATA_DIR ?? dshHomePath('pa')
    mainSessionId: pa-main
    pairing: { ttlMs: 600000, replyCooldownMs: 600000, codeLength: 6 }
    group: mention-only
    approval: { timeoutMs: 1800000, style: detail, showArguments: true, allowRevise: false }
    topics: quote
    delivery:
      order: [preferred, recent]
      retryBaseMs: 2000
      retryMaxMs: 300000
      switchAfterMs: 30000
      sendTimeoutMs: 60000
      minUploadBytesPerSecond: 65536
      orderHoldMs: 30000
      attachmentWaitMs: 600000
      unsupportedMaxAttempts: 5
      onUnknown: hold
      target: dm
    voice: { transcribeTimeoutMs: 60000 }
    typing: true
    retention: { inboundBodyDays: 30, inboundIdDays: 180, outboundDays: 90 }
```

- `delivery.channelOrder`：指定通道优先级。
- `delivery.target`：可改成通道 ID 到会话 ID 的映射。
- `topics`：可选 `quote`、`thread`、`off`。
- `group`：可选 `mention-only`、`all`、`off`。
- **审批规则**：网页「打扰和审批」实时写入 `approval.rules`。`externalMail`、`submitForm`、`browserLogin` 默认开启，`deleteFile` 默认关闭（适用于 DSH `bash` 和 `pwsh` 中常用的直接删除命令）；付款固定要求用户处理。

## 调度与投递细节

网关只负责把审批送到用户面前并收回答复。哪些动作要先问用户由 pa-policy 的 `approval` 开关决定。

### IM 来信识别与错误提示

网关通过 `source.paMessage` 或 `pa-agentmsg` 来源的 `replyTo` 识别 IM 来信。按钮入站 ID 带 `action:` 前缀，引用指向按钮所在消息。IM 来信轮次出错时，网关最多发一次失败提示；遇到 `EMPTY_RESPONSE` 时，若本轮最后一条 IM 来信之后最后一个成功的工具是 `im_send`，网关跳过提示。交给 `paAgentmsg` 的来信由其负责失败提示。

### 出站顺序控制

出站按通道、账号和会话排队，各队列并行。幂等通道的 `unknown` 或短时限速会安排原路同 key 重试；在此期间，后续普通消息留在原队列，`deliver()` 返回 `queued`，前一条退出重试等待后立即调度后续消息。

等待上限 `delivery.orderHoldMs` 默认 30 秒，从首次失败起算，重启后继续沿用（设为 `0` 可关闭顺序限制）。到达上限时，后续消息可先发，前一条仍按原计划重试；长回复的后段保留整段顺序。紧急消息、已有消息的编辑、配对消息及其他会话可继续；非幂等通道的 `unknown` 进入人工确认时后续消息可继续；网络或鉴权错误可改道。

### 审批标题生成

审批优先使用调用方提供的标题，其次使用适合给主人看的中文理由首行；长理由会缩短为标题，完整理由留在正文。DSH 优先采用工具提供的中文显示理由。缺少可用标题时，会按操作说明要运行命令、写文件或读取网页等。详细卡把工具名放在超时提示前一段，精简卡省略工具名。初始卡和结果卡的正文首段与卡片标题一致，适配器绘制独立标题时可去掉重复首段。

### 出站附件与失败处理

每次发送的基础时限由 `delivery.sendTimeoutMs` 设置（默认 60 秒）。带附件时，按本次实际发送的附件总字节数除以 `delivery.minUploadBytesPerSecond`（默认 65,536 字节/秒）累加估算上传时间，读不到大小的附件按 0 字节算；原路立即重试按同一规则计算。

打不开的附件会去掉并在正文列出文件名。平台不支持某个附件时，通道先尝试能发送它的在线通道，再尝试保留可发附件；删减后会列出未发出的文件和本机路径（只有附件的消息也会发说明）。若存在已绑定、已注册的通道暂时离线，非紧急消息默认最多等 10 分钟（可通过 `delivery.attachmentWaitMs` 修改），紧急消息和等待到期消息使用当前可用通道发送。

原发送结果未知时沿用原附件计划。纯文字被所有尝试的通道明确拒绝时，默认尝试 5 轮（可通过 `delivery.unsupportedMaxAttempts` 调整），随后在 `queue` 和 `status` 显示失败原因，可用 `pa-imgateway retry <key>` 恢复尝试。

### 入站并行、语音转写与停机

入站按通道、账号、会话和类型分别排队，同一道按收到顺序交给 PA。语音转写默认最多等 60 秒（可通过 `voice.transcribeTimeoutMs` 修改），到期后照常交付语音。同会话里能匹配到待审批项的文字回复优先处理。

`host.drain()` 调度已到期工作并等待队列推进，默认最多等 1 秒（可传 `{ timeoutMs }` 修改，设为 `0` 时只调度）；到达时限后，正在处理的消息继续运行，等待中的消息仍按顺序处理。`stop()` 会放弃等待尚未返回的转写及入站投递调用，并保留待处理记录；由外部服务处理到一半的请求可能继续运行，重启仍沿用原消息 ID。

## 开发与测试

适配器测试需要读取相邻的 `gateway` 目录，各仓库按如下目录名并排放置：

```bash
git clone https://github.com/Tobi1chi/pa-imgateway.git gateway
git clone https://github.com/Tobi1chi/pa-imgateway-feishu.git feishu
git clone https://github.com/Tobi1chi/pa-imgateway-weixin.git weixin
git clone https://github.com/Tobi1chi/pa-imgateway-telegram.git telegram
git clone https://github.com/Tobi1chi/pa-imgateway-wecom.git wecom
```

运行单元测试、类型检查、构建与集成测试：

```sh
node --test packages/*/test/*.test.ts
npm run typecheck
npm run build
npm run test:integration
```

`node --test packages/*/test/*.test.ts` 直接运行 TypeScript 测试。真 DSH 集成测试为每个用例创建独立的 home 和 profile，默认使用随机 loopback 端口上的 OpenAI 兼容假服务；沙盒禁止监听时，可用 `PA_TEST_MODEL_TRANSPORT=ipc npm run test:integration` 让相同的假模型通过测试进程 IPC 返回响应（仍经过 DSH 的 OpenAI 兼容 provider）。两种方式均只使用测试凭据。

## 许可

MIT，见 [LICENSE](LICENSE)。

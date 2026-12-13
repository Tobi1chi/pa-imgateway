# 适配器一致性测试

给平台适配器配一个可控制的假平台，把测试文件放进它自己的 `node --test` 入口。源码开发时从相对路径用，具体路径按你的目录层级调整。

```ts
import { defineConformance } from "../../gateway/packages/conformance/src/index.ts";
import { createHarness } from "./fake-platform.ts";

defineConformance("my-adapter", createHarness);
```

`createHarness({ t, dataDir })` 返回以下内容。

- `adapter` 是正常的适配器实例，使用 `dataDir` 保存位置和连接状态。
- `restart()` 用同一个状态目录和假平台重新构造适配器，返回尚未 start 的新实例。
- `stop()` 释放整个 harness。测试可能先调用适配器自己的 `stop()`，清理函数需要可重复调用。
- `platform` 提供 `FakePlatformDriver` 的方法。入站方法返回预期的完整入站 ID，`redeliver(id)` 用原平台 ID 重推，`acks()` 返回已确认的完整 ID。`sent()` 和 `edits()` 返回按顺序记录的 `{ messageId, message }` 数组，其中 `message` 是翻译回来的消息内容。`disconnect()` 和 `reconnect()` 模拟链路故障，`connections()` 和 `timers()` 可选，用于核对关闭后的连接和定时器数量。

套件用 `dm` 当作出站直聊标识。你的平台会话 ID 可以在 driver 映射到它。按钮型适配器用 `clickButton`，数字回复型用 `replyNumber`。故障注入用 `failNext(kind)`，`timeout` 表示平台不回答，适配器应最终返回 `unknown`。可用 `{ timeoutMs, failures }` 指定用例时限和此假平台能注入的故障。用例会按声明的能力和 driver 方法自动跳过，报告会说明原因。

想先看看现成的实现：

```ts
import { createFakeHarness, defineConformance } from "../../gateway/packages/conformance/src/index.ts";

defineConformance("内存假平台", createFakeHarness);
```

已构建的工作区也可以通过包名 `@pa-imgateway/conformance` 导入。

## 接入现有适配器

微信、Telegram 和企业微信可以在各自仓库的 `test/conformance.test.ts` 新建入口。以 `gateway` 和适配器目录并排放置为例，测试文件从 `../../gateway/packages/conformance/src/index.ts` 导入。把 harness 接到项目已有的假 HTTP 服务、Webhook 或 SDK 夹具，然后在适配器目录运行 `node --test test/conformance.test.ts`。

选与真实适配器相同的确认方式。

| 选项 | 确认点 | 测试行为 |
| --- | --- | --- |
| `ack: "after-sink"`（默认） | `sink.message()` 成功后向平台确认 | sink 拒绝时应保留未确认，平台可用原 ID 重投 |
| `ack: "durable-spool"`（例如飞书） | 写入自己的持久队列后向平台确认 | sink 拒绝时由适配器重试，重启从同一目录恢复。假平台只注入一次，sink 最终只成功一次 |

假平台需要提供 `injectText` 和 `acks` 才能运行持久队列用例。默认模式的拒绝重投用例还会调用 `redeliver`。 `restart()` 要重新创建适配器和其持久队列连接，保留同一个平台夹具、数据库路径及账号。两种模式的完整样例都在 [fake.test.ts](test/fake.test.ts)。

## 消息和卡片约定

- 纯图片、音频或文件入站使用空串 `text: ""`，字幕存在时才放进 `text`。图片出站也允许空串正文。
- 流式首发和中间 edit 带 `partial: true`，在首发返回的同一个平台消息号上 edit。最终 edit 省略 `partial`。需要用 partial 区分预览和定稿的适配器声明 `capabilities.editNeedsPartial: true`，并在 driver 记录的 `sent()`、`edits()` 中保留该值。
- 初始审批卡和结果卡的 `text` 第一段固定等于 `presentation.title`。纯文本平台按原文展示。卡片平台单独绘制标题时，从卡片正文去掉这段重复文字，其余正文照常保留。初始卡最后一段是超时提示，结果卡在标题之后保留确认时间和摘要。
- 按钮回传使用适配器收到的 button ID 原样作为 `InboundAction.buttonId`，数字回复也使用对应按钮的 ID。网关会解析自己的 token，交给 `paAgentmsg` 时还原业务 ID 并填写 `key`。

### 附件降级与确认

- 只有在正文和附件都确定没有发出时，适配器才返回 `unsupported`。如果已经发出一部分，或者发出后的结果无法确认，返回 `unknown`，让 host 沿用原发送计划。
- 降级后，适配器会拿到不同的 `OutboundMessage.key`。应按收到的完整 key 记录幂等状态和发送计划。网关仍用原 `UserDelivery.key` 关联回执、按钮、话题和主人回复。
- `sink.message()` 确认入站持久化。模型交付按会话和类型排队，同会话中匹配待审批项的纯文字回复可以先于转写完成处理。

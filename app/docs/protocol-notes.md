# 协议落地说明

[pa-mobile 的 protocol.md](../../../pa-mobile/docs/protocol.md) 是约定本身。这里记下主机端按真实网关和 DSH 接口实现时做的取舍，以及协议没写清、这里自己定下的行为。改协议时请一并看这份。

## 身份

| 网关字段 | 取值 |
| --- | --- |
| 通道 `channel` | `app` |
| 账号 `account` | 固定 `local` |
| 会话 `conversation`、发送者 `sender.id` | 设备 ID（`hello.device.id`，配对时登记） |
| 入站 ID | `app:local:<设备ID>:<clientId>` |
| `messageId`（回执、按钮） | 出站帧的 `key` |

每台手机是一个独立会话。网关一次只挑一个目标会话，多台手机时投给最近说过话的那台。

## 配对后绑定

`paImGateway` 服务只开放 `register`、`unavailable` 等接口，没有让通道直接绑定主人的入口。网关自己的 `pa-imgateway pair <码>` 是直接写网关 SQLite。适配器在 `POST /pa-app/pair` 成功后做同样的事：在 `gateway.sqlite` 的 `binding` 表写入 `app / local / <设备ID>`，并在 `seen` 表记一笔，效果和网关确认配对一致，手机还没说话前就能收到主动消息。

- 绑定的依据是配对码只在主机终端上出现，和 `pa-imgateway pair` 的信任前提相同。
- 网关数据库不在时（网关从没启动过），绑定会跳过并记警告。手机第一次发消息时网关按自己的流程回配对码，照做即可。
- `pa-app-pair revoke` 和适配器的 `revoke()` 同时删除网关里的绑定。
- 这依赖网关表结构 `binding(channel, account, senderId, name)` 和 `seen(...)`。网关以后若开放绑定接口，应改用接口。

## 通道状态

| 情况 | 报给网关的状态 |
| --- | --- |
| 至少一台手机在线 | `connected` |
| 有配对的手机，但都不在线 | `reconnecting`（「手机不在线」） |
| 没有配对的手机 | `needs-login`（提示运行 `pa-app-pair`） |

手机在后台时常断开，所以 `reconnecting` 是常态。网关不会把消息交给非 `connected` 的通道，直接走飞书等备选；手机连上后状态变回 `connected`，网关会立刻重排待发消息。

## send()

按协议实现：没有在线连接立刻返回 `network`，不写帧；写帧后 `ackTimeoutMs`（默认 10 秒）内收到覆盖它的 `ack` 返回 `ok`，否则撤回并返回 `network`。补充：

- 在等确认期间手机断线又在窗口内重连，帧会随补发送到，确认后照样 `ok`。
- 主机重启时，上个进程留下的未确认帧一律撤回。
- 会话不是已配对的设备（从没配对或已解除）返回 `auth`。出站附件读不到返回 `unsupported`。
- 网关一致性套件把「平台不回答」映射为 `unknown`。协议要求超时返回 `network` 并撤回，所以一致性测试只跑 `network` 和 `auth` 两种故障，超时由本包自己的测试覆盖。
- 超过 16,000 个 UTF-16 码元的正文拆成几条 `deliver`，`key` 依次为 `key`、`key#2`、`key#3`…，`messageIds` 列出全部，按钮和附件放在第一条。协议写的 `messageIds: [key]` 对应不拆分的情况。网关对回复会先按同样的上限拆分，所以实际很少触发。
- 同一个 `key` 已确认过的再发直接返回原 `messageIds`，不重写帧；撤回过的会重新发（新的 `seq`）。

## deliver 的 kind 和 tier

- `presentation.kind = "reply"` → `kind: "reply"`，其他（含没有 presentation 的网关通知）→ `kind: "notice"`。
- `tone` 为 `danger` / `warning` → `tier: 3`，其余 → `tier: 2`。回复也填 2，App 看 `kind: "reply"` 决定前台不弹通知，正好是协议说的「后台按 2」。
- v1 不产生 `briefing` 和 4 档。
- `approval` 帧没有 `tier` 字段，App 按 3 档处理。

## 审批

协议规定 `edit: false`。网关对已点过按钮的审批卡只会尝试「编辑原消息」，通道不支持编辑时直接放弃，不会再发消息。所以 `approval-state` 由适配器自己合成：

- 手机对审批卡点按钮（`action.key` 是一张审批卡），网关收下后：`allow` → `approved`，`reject` / `revise` → `rejected`。按钮 ID 带网关加的 8 位前缀（`xxxxxxxx.allow`），会先去掉。
- 超时、在网页上处理、被取消时，网关改发一条 key 为 `approval:<id>:result:…` 的通知。适配器把它变成 `approval-state`（`expired` / `handled-elsewhere`，被取消也记为 `handled-elsewhere`），同时把通知原文作为 `deliver`（notice）发出。
- 已过期的卡又被点了，网关回 `approval:<id>:late`，适配器补发 `expired`，覆盖先前合成的状态。
- 缺口：审批在别的通道用文字「同意」处理时，手机收不到 `approval-state`，卡片要等 App 自己清理。若改成 `edit: true`（编辑 = 用同一个 `key` 重发，App 本来就按 `key` 更新），网关会把所有结果都送来，建议协议 v2 考虑。
- `expiresAt` 不填：网关交给通道的 `OutboundMessage` 不带截止时间，只在正文里写了「N 分钟内没回」。
- `badge.waiting` 是这台手机上还没结束的审批卡数量，连上时和数量变化时发送。

## 入站

- `accepted` 在网关的 `sink.message()` / `sink.action()` 成功返回后才发。网关拒收时不发任何帧，App 应在重连后用同一个 `clientId` 重发未被接受的消息。同一个 `clientId` 第二次来回 `duplicate: true`，不再交给网关。
- `message` 帧没有时间字段，`at` 取主机收到的时间。
- `topic` 映射成网关的 `threadId`：取这台手机上第一条带该 `topic` 的出站帧的 `key`，网关据此找回话题。
- 附件 `id` 必须是这台手机自己上传的文件。找不到的附件丢掉，并在正文末尾注明「有个附件没找到」。
- 正文和附件都为空的 `message` 回 `accepted` 后丢弃，避免 App 反复重发。

## 连接

- 收到的第一帧不是 `hello` → `error unauthorized` 后 4401。重复的 `hello`、未知的帧类型、二进制帧都按 4400 处理。
- 除 4409 外，关闭前都先发 `error` 帧。4409 没有对应的 `error.code`，直接关闭。
- `hello.lastSeq` 同时当作累计确认。若它大于主机记录的最大序号（主机状态被清过），主机把序号抬到这个值，之后的帧继续递增。
- `ping` 的 `ts` 接受数字或字符串，`pong` 原样带回。主机 25 秒没收到任何帧发 `ping`，60 秒没收到就断开。
- `status` 只有 `typing`：网关调 `typing()` 时发 `typing: true`，6 秒内没有新的调用或已发出回复时发 `typing: false`。`activity` 没有数据来源，暂不发送。

## HTTP

- `POST /pa-app/pair`：码不区分大小写，可带空格和连字符。用过的码返回 404 `not-found`（和网关 `pa-imgateway pair` 一致），过期 410，请求格式不对 400。一分钟内错 10 次后返回 429。码 8 位，取自不含 0/O/1/I 的 32 个字符，默认 5 分钟有效。
- 响应里的 `avatarUrl` 默认是相对路径 `/pa-app/avatar?v=<修改时间>`。在 `config.json` 设了 `publicUrl` 时给完整地址。取头像同样要带令牌。
- `POST /pa-app/files` 默认上限 50 MiB，超出 413。`X-File-Name` 可做百分号编码以保留中文文件名。`kind` 按 MIME 判断（`image/*`、`audio/*`、其他）。文件保留 30 天。
- `GET /pa-app/files/:id` 只能取自己上传或发给自己的文件，别的设备的文件返回 404。
- 解除配对可在另一个进程里执行（`pa-app-pair revoke`），运行中的适配器最晚在下一次心跳检查（不超过 5 秒）时以 4401 关闭那条连接。

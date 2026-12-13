# pa-imgateway-weixin 设计与契约

微信 ClawBot（iLink）通道适配器。只翻译平台消息，不含业务判断。上游参考代码（MIT，腾讯）在 prompt 里给出的只读目录；改写处保留声明到 `THIRD_PARTY_NOTICES.md`。身份字段见 `docs/compliance.md`，必须照填。

## 1. 包结构

一个包 `@pa-imgateway/weixin`，Node ≥ 24.9、ESM、可擦除 TypeScript、`node:sqlite`，无原生扩展。运行依赖只允许：`qrcode-terminal`（终端二维码）、`silk-wasm`（语音转 wav）。

```
src/contract.ts     ChannelAdapter 等类型（照抄共用说明第 6 节）
src/index.ts        导出 createWeixinAdapter、loginWeixin、loadAccount、类型
src/config.ts       配置、默认值、身份字段
src/api.ts          HTTP + 无损 JSON + 错误分类
src/cdn.ts          AES-128-ECB、上传、下载
src/state.ts        state.db
src/inbound.ts      平台消息 → InboundMessage / InboundAction
src/outbound.ts     拆条、发送账本、错误映射
src/markdown.ts     Markdown 过滤和拆分
src/login.ts        登录流程（不碰终端，交互全靠 ui 回调）
src/adapter.ts      轮询、状态、收尾
src/plugin.ts       Cordis 薄插件（唯一依赖 DSH 的文件）
bin/pa-weixin.ts    命令行：login / status / logout / trial / push
cordis.patch.yml
```

## 2. 公开接口

```ts
createWeixinAdapter(o: { dataDir: string; config?: Partial<WeixinConfig>; logger?: Logger; now?: () => number }): ChannelAdapter
loginWeixin(o: { dataDir: string; config?: Partial<WeixinConfig>; ui: LoginUi; verifyPin?: boolean; signal?: AbortSignal;
  sleep?: (ms:number)=>Promise<void>; now?: () => number }): Promise<LoginResult>
interface LoginUi {
  askOwner(): Promise<"self" | "other">;
  showQr(content: string, kind: "bind" | "realname"): void | Promise<void>;
  askPin(attempt: number): Promise<string>;      // attempt 从 1 起；2 起表示上次不对
  say(text: string): void;
}
type LoginResult =
  | { status: "confirmed"; account: WeixinAccount }
  | { status: "already-bound"; hasLocalAccount: boolean; message: string }
  | { status: "failed"; reason: "qr-failed"|"realname-denied"|"realname-timeout"|"realname-invalid"|"ticket-failed"|"too-many-refreshes"|"timeout"|"aborted"|"bad-response"; message: string };
interface WeixinAccount { version: 1; botToken: string; ilinkBotId: string; baseUrl: string; ilinkUserId: string; savedAt: string }
loadAccount(dataDir: string): WeixinAccount | undefined
```

`dataDir` 是 `PA_DATA_DIR`；自己的目录是 `<dataDir>/pa-imgateway/weixin/`（0700）：`config.json`（可选，用户设置，0600）、`account.json`（登录写入，0600，原子替换）、`state.db`（0600）、`media/`、`lock`。

### WeixinConfig 默认值

| 键 | 默认 | 说明 |
|---|---|---|
| apiBaseUrl | `https://ilinkai.weixin.qq.com` | 登录起点；登录后用 account.baseUrl |
| cdnBaseUrl | `https://novac2c.cdn.weixin.qq.com/c2c` | |
| acctBaseUrl | `https://weixin110.qq.com` | 实名 CGI |
| trustedHosts | `["qq.com"]` | 服务端给的 URL（baseurl、redirect_host、upload_full_url、full_url）host 必须等于或是其子域，且为 https；http 只在 apiBaseUrl 本身是 http 时允许（本地假后端）。不合格就当没有该字段或报错，不带 token 访问 |
| protocolVersion | `3.0.0` | channel_version = `${protocolVersion}/pa-weixin-${包版本}` |
| botAgent | `PA-Weixin/<包版本> DSH/0.2.2-rc.5` | 按协议清洗，空则 `PA-Weixin` |
| appId | `bot` | |
| longPollTimeoutMs | 35000 | 服务端 `longpolling_timeout_ms` 优先（夹在 1s–120s）。客户端超时 = 该值 + 10s |
| requestTimeoutMs | 15000 | 含读正文 |
| reconnectBaseMs / reconnectMaxMs | 1000 / 60000 | 指数退避加抖动 |
| staleRetryMs | 3600000 | `-14` 后多久再试一次 |
| accountPollMs | 2000 | 检查 account.json 变化 |
| windowCooldownMs | 600000 | 见 5.3 |
| rateLimitBaseMs / rateLimitMaxMs | 60000 / 1800000 | 见 5.3 |
| receiptless | `"unknown"` | `"unknown"` 或 `"ok"`，见 5.2 |
| maxTextLength | 2000 | 按字符（code point）拆条 |
| partIntervalMs | 500 | 同一会话两次 sendmessage 的最小间隔 |
| choiceTtlMs | 86400000 | 选项有效期 |
| typingTtlMs | 15000 | |
| maxMediaBytes | 104857600 | 收发都查 |
| mediaIdleTimeoutMs | 30000 | 等待响应或无数据的上限 |
| mediaRetentionDays | 30 | 启动时清理；0 不清 |

`config.json` 同名键覆盖默认，`o.config` 再覆盖。

## 3. 登录

严格按协议文档“二维码登录”一节的状态机。要点：
- 本人：`get_bot_qrcode` 请求体只有 `local_token_list`（本机已有账号的 token，没有就空数组）。他人：先实名，再带 `bot_spam_ticket`。`verifyPin` 为真才带 `bot_spam_business_data`。
- 取码 POST 带 JSON 头、`AuthorizationType`、`X-WECHAT-UIN`，不带 `Authorization`、不带 `base_info`；状态轮询 GET 只带应用头；实名 CGI 只有 `Accept`。
- 网络错误按 `wait` 继续，但要退避至少 1 秒，不能空转；`wait` 立即返回时也至少隔 1 秒。总时限 8 分钟。
- 任何包含 `need_verifycode` 的状态要 PIN；只收数字，空或非数字在 ui 层重问（loginWeixin 也要防）。
- `expired` / `verify_code_blocked` 换码，计数规则照协议；ticket 剩余不足 60 秒不换。
- `scaned_but_redirect` 换主机（校验 trustedHosts）。`binded_redirect` → `already-bound`。
- `confirmed` 缺 `bot_token` 或 `ilink_bot_id` → `bad-response`，不写文件；`baseurl` 缺失用 apiBaseUrl。
- 展示码之后 60 秒仍是 `wait`：`ui.say` 一次提示“如果手机提示‘运行环境存在风险’，是微信拦下了这次连接。请先停下，不要反复扫码”。
- 日志和异常里不得出现 token、ticket、PIN、二维码值、context_token。

## 4. 收消息

- `start(sink)`：抢 `lock`（同机只允许一个轮询者，死进程的锁可回收；抢不到 → `failed` 并说清）。没有 account.json → `needs-login`，detail 说清跑什么命令，`start` 正常返回并盯着 account.json，登录后自动接上，不用重启。account.json 换了账号或 token 也自动切换。
- 有账号：`notifyStart`（失败只记日志）→ 先把 state.db 里没投递完的消息投完 → `getupdates` 循环。第一次成功返回后报 `connected`。
- 每批：原始消息 + 新 `get_updates_buf` 在一个事务里落库 → 按顺序逐条 `await sink.message/action` → 成功后标记已处理（该条原文清掉）。**一批没投完不发下一次 getupdates**（等于 sink resolve 之后才向平台确认）。sink 抛错：退避重试同一条，不跳过。
- 去重键：`message_id`（uint64 无损，存字符串）；没有就 `seq`，再没有就 `client_id`，再没有就内容哈希 + create_time_ms。已处理的键保留最近 10000 个。
- 游标只在非空时更新，按账号分开存。
- `message_type===2`、`delete_time_ms>0` 的不投递。`group_id` 非空：`isGroup:true`、conversation=`group:<group_id>`（ClawBot 现在没有群聊，只做保守翻译）。
- `ret`/`errcode` 为 `-14`：报 `needs-login`（detail 说明登录失效、重新扫码），停轮询；`staleRetryMs` 后或 account.json 变化后再试。其他非零、网络错误：`reconnecting` + 退避；恢复后 `connected`。同一状态不重复上报。
- 游标被服务端拒绝的情况协议没写，不猜。
- `stop()`：取消长轮询和在途请求、`notifyStop`（最多等 2 秒）、释放锁、关库。可以重复调用；stop 后可以再次 start。

### 4.1 翻译

- `id` = `weixin:<ilinkBotId>:<去重键>`；account=ilinkBotId；conversation=sender.id=from_user_id；`at` 用 create_time_ms（缺失用当前时间）。
- 文本项按行拼接。语音的 `voice_item.text` 只放附件 `transcript`，不进 text（网关约定纯语音 text 为空串）；音频没下载成功、没有语音附件时才写进 text。语音下载后用 silk-wasm 转 wav（audio/wav）；转不了就留原文件 audio/silk。有转写时下载失败不算错。
- 图片/文件/视频下载解密存 `media/<日期>/`，文件名清洗（去路径、控制字符、过长截断，重名不覆盖）。视频按 `file` + `video/mp4`。mime 看文件头，其次扩展名。
- 密钥顺序：图片 `image_item.aeskey`（hex）→ `media.aes_key`；两者都没有就是明文图片。`aes_key` 两种编码都认。文件带 `md5` 时校验。
- 附件最终失败（重试 3 次，4xx、解密失败不重试）：不阻塞，`text` 追加一行 `[图片没能下载：原因]`。解密失败专门说明“微信对重复发送的文件有已知问题，改个名字再发一次”。
- `ref_msg`：`replyTo` = `svr_id`，没有就 `message_item.msg_id`；能在本地账本找到的发出消息，用那条的 id。引用的文字以 `> ` 开头放在 text 前面（最多 500 字）；只有 svr_id、本地账本里有原文时也补上。
- `context_token` 存库（会话 → 最新 token、收到时间、本 token 已发条数），收到新消息才换；重启保留。收到新消息同时清除该会话的 5.3 冷却。

### 4.2 “回复 1 / 2”

- 带按钮的消息末尾加：`\n\n回复数字选择：\n1. 同意\n2. 拒绝`。
- 同一会话还有未答的选项时，新消息的编号接着往下排（3、4…），这样每个数字只对应一个按钮。都答完或过期后从 1 重来。编号按 `key` 固定，重发不变。
- 入站纯文本（只有一个文本项）匹配：全角半角数字，允许 `1.`、`1、`、`回复1`、`选 1`；或者和某个未答按钮的 label 完全相同且唯一。引用回复指向某条带按钮的消息时，只在那条的按钮里匹配，此时也接受它的第几个（如该条是 3/4，回复“1”指第一个）。
- 匹配到 → `sink.action`，`id` = 该消息的 id，`messageId` = 带按钮的那条发出消息的 id，不再调 `sink.message`。resolve 之后该组选项作废。没匹配到照常 `sink.message`。
- 发送结果是 ok 或 unknown 的才算“未答”（用户可能看到了）；明确没发出去的不算。只有该会话里那个人的回复算数。

## 5. 发消息

### 5.1 拆条

Markdown 过滤参考上游 markdown-filter（保留微信能显示的：粗体、行内代码、代码块、表格、分隔线、H1–H4；H5/H6 去标记，图片语法去掉但保留 alt 和链接，包住中文的斜体去标记）。链接 `[文字](url)` 变 `文字（url）`，文字和 url 相同就只留 url。超长按段落、行、字拆，不拆坏代码块（续条补上围栏）。先文本后附件。每条附件一次请求。`voice` 附件按文件发（微信机器人不支持语音条）。图片格式不是 jpeg/png/gif/webp 的按文件发。
会话没有文本也没有附件 → `unsupported`。群会话 → `unsupported`。

### 5.2 账本与结果

- 账本按 `key` + 内容哈希记录每一条的结果。同一 key 再发：已 ok 的条跳过，接着发没发的；全部 ok 就返回原来的 messageIds，不再联网。保留 7 天。进程崩溃在“请求已发出、没拿到结果”之间的条按 unknown 记，同 key 再来时照网关要求重发该条（适配器自己不重发）。
- `client_id` = `pa-weixin-<sha256(key, 序号)前 32 位>`，重发不变。服务端是否去重未验证，不能依赖。
- 响应有 `message_id` → 成功，messageIds 里放它。`ret` 为 0 或缺失但没有 `message_id` → 按 `receiptless`：`unknown`（默认，detail 用人话说明近期不少账号这种情况手机上看不到）或 `ok`（用 client_id）。
- 同一会话的发送串行；不同会话可以并行。同一个 key 并发调用只发一次，共享结果。

### 5.3 错误映射

| 情况 | 结果 |
|---|---|
| 会话没有 context_token | `window-closed`，不联网 |
| `ret=-2` 且 errmsg 含 rate/limit/频 | `rate-limited`，`retryAfterMs` 从 rateLimitBaseMs 指数到上限；期间该会话直接返回 rate-limited 不联网；成功一次或收到用户消息后归零 |
| 其他 `ret=-2`（prepare failed、空 errmsg） | `window-closed`；`windowCooldownMs` 内同会话直接返回 window-closed（带剩余 retryAfterMs）不联网，之后允许再试一次；收到该会话新消息立刻解除 |
| `ret`/`errcode` = -14，HTTP 401/403 | `auth`，并报 `needs-login` |
| HTTP 429 | `rate-limited`，认 Retry-After |
| 连接没建立（ECONNREFUSED、ENOTFOUND、EAI_AGAIN、ENETUNREACH、EHOSTUNREACH、UND_ERR_CONNECT_TIMEOUT、TLS 握手错） | `network` |
| 请求发出后超时、断开、HTTP 5xx、正文不是 JSON | `unknown` |
| 其他非零 ret、其他 4xx | `unknown`，detail 写明“微信拒绝了：ret=… errmsg=…” |
| 没登录 / needs-login 状态 | `auth`，不联网 |
| 取上传地址、传 CDN、读本地文件失败（消息还没发） | `network`（网络原因）/ `unsupported`（文件不存在、太大）/ 上面的业务码照表映射；绝不是 unknown |
| stop 之后调用 | `network` |

不论什么错误 `send` 都 resolve，不抛。detail 是给人看的中文，不含凭证。
多条消息中途失败：返回失败那条的原因；已发的记在账本里。

### 5.4 上传

照协议 CDN 上传一节；`x-encrypted-param` 必须非空；4xx 立即停；其余最多 3 次（短退避）。

### 5.5 正在输入

`typing(conversation)`：getconfig 拿 ticket（缓存，有 TTL 和失败退避）→ sendtyping status 1；同会话 5 秒内不重复；`typingTtlMs` 没续就发 status 2；`send` 完成后若正在输入也发 2。任何失败都吞掉（debug 日志），不影响收发。

## 6. 能力声明

`markdown:true, buttons:false, edit:false, typing:true, threads:false, inbound:[text,image,voice,file], outbound:[text,image,file], maxTextLength, proactive:{mode:"window"}`。`windowHours` **不写**：公开报告从 2 分钟到 24 小时不等，没有官方数值。

## 7. DSH 插件

`name="pa-imgateway-weixin"`，等到 `paImGateway` 服务出现再 register；服务消失或插件卸载时注销并 stop（网关负责调 start/stop 还是适配器自己 start，以共用说明为准：网关调 `start(sink)`）。没有网关不报错。数据目录：config.dataDir → `PA_DATA_DIR` → `$DSH_HOME/pa`（`~/.dsh/pa`）。插件不读模型、不占 turn。

## 8. 命令行 `pa-weixin`

- `login [--pin]`：问本人/他人，画终端二维码（同时打印可复制的内容），PIN 输入，成功后提示“去微信里给它发一句话”。
- `status`：是否登录、账号后 4 位、各会话上次收到消息时间、冷却状态。不打印凭证。
- `logout`：删本机 account.json（先确认），提示微信里怎么解绑。
- `trial`：不依赖 DSH 的真机试用。跑适配器，把收到的消息打印出来并自动回一条（能回显文字、附件类型、按钮演示“回复 1 / 2”），收到 `/图`、`/文件`、`/长文`、`/按钮`、`/输入中` 时演示对应能力；`--push-after 10m,2h,11h,15h,20h,24h,26h` 在**最后一条入站消息之后**的这些时刻各主动推一条（文字里带编号和时刻），用户再发消息就重新计时。结果写 `trial-log.jsonl`（时间、动作、ret、errmsg、有没有 message_id、间隔；不含正文和凭证），退出时和 `trial --report` 打印一张表。`--no-echo` 只收不回。进程重启后从库里的最后入站时间继续排推送，已推过的不重推。
- `push <文字>`：用已存会话推一条，打印结果。
- dataDir：`--data-dir` → `PA_DATA_DIR` → 报错。

## 9. 测试

`node --test`，用进程内假后端（真 HTTP 服务器，随机端口，含 CDN 和实名 CGI），时间相关用配置缩短，不睡真实长时间。

<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway

**IM channel gateway, CLI, and adapter conformance suite for DeepSeek Harness PA**

[简体中文](README.md) · **English**

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Default_Assembly-4150D6?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[Overview](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/README.en.md) · [App Assembly](https://github.com/Tobi1chi/pa-app/blob/main/README.en.md) · [Module Docs](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway.md)

</div>

---

Connects Feishu/Lark, WeChat, Telegram, or WeCom channel adapters to DeepSeek Harness (DSH) so a single PA can receive messages, reply, and prompt for tool approval across platforms. This repository provides the gateway core, CLI, and adapter conformance test library; connecting to real IM platforms requires installing the corresponding channel adapters.

## Requirements & Packages

- **Runtime**: Node.js >= 24.9, DeepSeek Harness `0.2.2-rc.5`

| Package Path | Package Name | Responsibility |
| --- | --- | --- |
| `packages/core` | `@pa-imgateway/core` | Standalone SQLite gateway implementing pairing, routing, idempotency, approvals, and replies |
| `packages/conformance` | `@pa-imgateway/conformance` | Adapter conformance test suite; see [Conformance Suite](packages/conformance/README.md) |
| `packages/dsh` | `@pa-imgateway/dsh` | Provides the `paImGateway` Cordis service, DSH bundle patch, and `pa-imgateway` CLI |

## Installation & Pairing

Build and register the plugin from the repository root:

```sh
npm install --ignore-scripts
npm run build
dsh plugin --profile pa add ./packages/dsh
dsh --profile pa
```

Install the desired channel adapters into the same PA profile and configure each according to its documentation. By convention, adapter configs live at `$PA_DATA_DIR/pa-imgateway/<channel>/config.json` with `0600` permissions. Adapters missing configuration can report what is missing via `paImGateway.unavailable(id, detail)`.

Messaging the PA privately for the first time returns a pairing code. Run the `pa-imgateway pair <code>` command shown on the pairing card on the host running PA. Once bound, the gateway continues processing the last message sent during the pairing validity window. From a workspace checkout, invoke the same CLI with `node packages/dsh/lib/bin/pa-imgateway.js`.

```sh
pa-imgateway pair <code>
```

### CLI & Data Storage

| Command | Purpose |
| --- | --- |
| `pa-imgateway pair <code>` | Pair and bind an owner account |
| `pa-imgateway status` | Show gateway heartbeat, channel status, bindings, send windows, and queues |
| `pa-imgateway pairs` | List active pairing codes |
| `pa-imgateway bindings` | List channel, account, and sender bindings |
| `pa-imgateway unbind <channel> <account> <sender>` | Remove a binding |
| `pa-imgateway queue` | Inspect queued, unconfirmed (`unknown`), and halted messages |
| `pa-imgateway retry <key>` | Ask the host to retry a message (for unconfirmed results, check the platform first) |

The CLI and plugin share `$PA_DATA_DIR/pa-imgateway/gateway/gateway.sqlite`. When `PA_DATA_DIR` is unset, it defaults to `pa` under the DSH home directory. `--data-dir` also accepts a directory containing an existing `gateway.sqlite`. Setting `PA_DATA_DIR` to an absolute path is recommended.

Channel states, queues, pending pairing messages, and received attachments are stored in this directory (`0700` permissions; SQLite uses WAL mode and a 5-second busy timeout). One host runs per data directory, and the CLI can operate on the same database from another process.

## Channel Behavior & Tools

### Routing, Approvals & Lifecycle

- **Scope**: By default, only processes owner DMs or group messages mentioning the PA. A single PA can bind multiple platform accounts.
- **Outbound Routing**: New messages to the owner default to the most recently used DM channel. If an adapter declares a send window and it closes, the gateway tries other channels. Temporarily undeliverable messages stay in SQLite for inspection and retry via CLI.
- **Message Tool & Typing**: The main PA uses `im_send` to reply to web or IM users and may call it multiple times per turn. Web UI renders tool calls as PA message bubbles; IM channels send each as a complete message. Typing status is shown while processing an IM turn until the turn ends.
- **Approval Replies**: Approvals can be answered via card buttons or by quoting the card with replies like "同意", "行", or "不行". When only one approval is pending, sending "同意", "不同意", or "拒绝" directly also answers it. Timeouts do not cancel approvals automatically yet; restarts invalidate unanswered approvals.
- **Concurrent Web & IM Approvals**: Either web UI or IM can answer an approval; the first valid decision wins. In DSH rc.5, the web prompt may remain visible until answered on web or cancelled by the original request signal, though a late web response does not alter the tool result.
- **Session Wakeup & Bus**: Owner messages are delivered only after DSH finishes loading plugins. When `paAgentmsg` is installed, messages and button actions are routed through it. When running the gateway standalone, the first owner message wakes `pa-main` with an initial working directory of `$PA_DATA_DIR/workspace`. Ambiguous delivery outcomes stay on the original delivery target.
- **Attachments & External Content**: Images are passed to DSH's attachment service; if type or size exceeds limits, the model receives the file path, and copy failures are noted in the body text. Voice messages include transcripts when available; files include path and MIME type. Owner messages are treated as instructions; adapters ingesting other sources must handle external content at their own entrypoints.
- **Unknown Outcomes & Retries**: When a platform lacks idempotent sending and an attempt returns an uncertain result, the gateway defaults to holding for manual confirmation. `urgent` messages and `delivery.onUnknown: switch` try other channels (the original channel's message may still appear if it went through). Adapters supporting idempotent sends retry along the same route with the original `key`.
- **Retention & Logging**: Periodically cleans completed inbound bodies and attachments (default 30 days), inbound deduplication IDs (180 days), and delivered outbound records (90 days). Pending and unconfirmed messages are retained. Logs record only channel IDs and failure categories.

### The `im_send` Tool

`im_send` is available only in the configured main session:

- `text` is required. `options` provides clickable choices; `files` takes local file paths (relative paths resolve against the session's current working directory). JPEG, PNG, GIF, and WebP are sent as images; other formats are sent as files. Missing paths or directories return an error.
- Leaving `to` empty replies to the last user message in the current turn (web messages show on web only; IM group chats quote the incoming message). If no user message exists in the turn, it routes to the most recently used IM DM, or web-only if no channel is bound. `to` accepts a bound channel ID, a conversation ID where the owner has sent messages, or `channel:conversation`. Web turns can also send to IM via `to`, omitting incoming-message quotes when an explicit target is given.
- `topic` links messages and button responses to the same topic. When `paAgentmsg` with `imSend` support is installed, both web and IM replies are registered first, and IM delivery uses the returned key, buttons, and topic. Without the bus, IM button clicks enter the main session as user messages. The tool reports web-displayed, delivered, queued, unknown, or failed states; queued messages are retried by the gateway.
- After a successful `im_send`, the tool hints that the main PA may end the turn directly. If a turn ends normally leaving plain assistant text after the last user message without a successful `im_send`, the gateway reminds the main PA once along the original reply route (excluding voice turns and reminder turns with no new incoming message).

## Configuration

Override `pa-imgateway` settings in your DSH profile patch as needed. Available fields and defaults:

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

- `delivery.channelOrder`: specifies channel priority order.
- `delivery.target`: can be set to a map of channel ID to conversation ID.
- `topics`: `quote`, `thread`, or `off`.
- `group`: `mention-only`, `all`, or `off`.
- **Approval Rules**: Web UI "Interruptions & Approvals" writes directly to `approval.rules`. `externalMail`, `submitForm`, and `browserLogin` are enabled by default; `deleteFile` is off by default (covering common direct delete commands in DSH `bash` and `pwsh`). Payments always require user handling.

## Scheduling & Delivery Mechanics

### Inbound IM Recognition & Failure Notices

The gateway identifies IM incoming messages via `source.paMessage` or `replyTo` from `pa-agentmsg`. Button inbound IDs carry an `action:` prefix and quote the message containing the button. When an IM turn fails, the gateway sends at most one failure notice. On `EMPTY_RESPONSE`, the gateway skips the notice if the last successful tool after the final IM message in the turn was `im_send`. Messages handed to `paAgentmsg` have their failure notices handled by it.

### Outbound Ordering

Outbound messages queue per channel, account, and conversation, with queues running in parallel. For idempotent channels, `unknown` outcomes or brief rate limits schedule same-route retries with the original `key`; while waiting, subsequent normal messages remain queued (`deliver()` returns `queued`) and dispatch immediately once the blocking item leaves retry wait.

The wait cap `delivery.orderHoldMs` defaults to 30 seconds from the first failure and persists across restarts (`0` disables ordering hold). Once the cap expires, subsequent messages may send ahead while the earlier one keeps retrying on schedule; trailing chunks of long replies preserve full-message ordering. Urgent messages, edits to existing messages, pairing messages, and other conversations proceed unblocked. When a non-idempotent channel enters manual confirmation on `unknown`, subsequent messages proceed; network or auth errors may reroute.

### Approval Card Titles

Approvals prioritize the caller-supplied title, followed by the first line of the owner-facing Chinese reason (long reasons are shortened for the title while the full reason stays in the body). DSH prefers the tool's Chinese display reason. When no usable title is available, a descriptive title is generated for operations such as running commands, writing files, or reading web pages. Detail cards place the tool name just before the timeout line; compact cards omit the tool name. Both initial and result cards repeat the title as the first body paragraph; adapters rendering a separate card header may strip the duplicate leading paragraph.

### Outbound Attachments & Failures

Base send timeout is set by `delivery.sendTimeoutMs` (default 60 seconds). When attachments are included, upload time is added by dividing the total bytes of attachments actually sent by `delivery.minUploadBytesPerSecond` (default 65,536 bytes/s; unreadable sizes count as 0 bytes). Immediate same-route retries use the same calculation.

Unreadable attachments are dropped and listed by filename in the body text. When a platform rejects an attachment as unsupported, the gateway first tries online channels that support it, then falls back to keeping supported attachments and lists any omitted files with their local paths (an explanation is still sent for attachment-only messages). If a bound, registered channel is temporarily offline, non-urgent messages wait up to 10 minutes by default (`delivery.attachmentWaitMs`); urgent and expired-wait messages send via currently available channels.

Retries after an `unknown` send keep the original attachment plan. When plain text is explicitly rejected by all attempted channels, the gateway retries up to 5 rounds by default (`delivery.unsupportedMaxAttempts`), then records the failure reason in `queue` and `status`; use `pa-imgateway retry <key>` to resume attempts.

### Inbound Concurrency, Transcription & Shutdown

Inbound queues are partitioned by channel, account, conversation, and kind, delivering messages in arrival order per queue. Voice transcription waits up to 60 seconds by default (`voice.transcribeTimeoutMs`), delivering the voice message normally if the timeout expires. Text replies matching a pending approval in the same conversation are prioritized.

`host.drain()` schedules due work and waits for queue progress (default up to 1 second; pass `{ timeoutMs }` to adjust or `0` to schedule only). At the timeout, in-flight messages continue running and queued messages remain ordered. `stop()` abandons waiting on pending transcriptions and inbound deliveries while keeping pending records intact; external calls already in flight may continue, and restarts preserve original message IDs.

## Development & Testing

Adapter tests expect an adjacent `gateway` directory. Clone the ecosystem repositories side-by-side with these directory names:

```bash
git clone https://github.com/Tobi1chi/pa-imgateway.git gateway
git clone https://github.com/Tobi1chi/pa-imgateway-feishu.git feishu
git clone https://github.com/Tobi1chi/pa-imgateway-weixin.git weixin
git clone https://github.com/Tobi1chi/pa-imgateway-telegram.git telegram
git clone https://github.com/Tobi1chi/pa-imgateway-wecom.git wecom
```

Run unit tests, type checks, build, and integration tests:

```sh
node --test packages/*/test/*.test.ts
npm run typecheck
npm run build
npm run test:integration
```

The first command executes TypeScript tests directly. Real DSH integration tests create isolated homes and profiles per case, using an OpenAI-compatible mock server on a random loopback port by default. When sandbox rules prohibit listening on ports, run `PA_TEST_MODEL_TRANSPORT=ipc npm run test:integration` so the same mock model responds over test-process IPC while still traversing DSH's OpenAI-compatible provider. Both modes use test credentials only.

## License

MIT. See [LICENSE](LICENSE).

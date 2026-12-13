<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway-wecom

**WeCom Smart Bot WebSocket channel adapter (`@pa-imgateway/wecom`) for DeepSeek Harness PA**

[简体中文](README.md) · **English**

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Mock_Verified-D97706?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[Overview](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/README.en.md) · [App Assembly](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.en.md) · [Module Docs](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway-wecom.md)

</div>

---

`@pa-imgateway/wecom` connects a WeCom Smart Bot to the PA IM gateway over a WebSocket long connection, receiving DMs and group `@` mentions with support for Markdown, attachments, streaming replies, proactive push, and approval buttons. Pairing, approval rules, and reply content are governed by the gateway.

> [!WARNING]
> **Verified only against a mock WeCom server (`假企微`) so far; real WeCom device verification has not been completed.** Docs: [Device Test Checklist](docs/device-test.md) · [Integration Research](docs/research.md) · [Delivery Report](docs/delivery.md)

## Installation & Setup

Requires **Node.js >= 24.9** and targets **DSH `0.2.2-rc.5`**.

```sh
npm ci --ignore-scripts
npm run build
node lib/bin/pa-wecom.js init
```

`init` prints the resolved configuration path: `$PA_DATA_DIR/pa-imgateway/wecom/config.json` by default, falling back to `$DSH_HOME/pa-imgateway/wecom/config.json` and then `~/.dsh/pa-imgateway/wecom/config.json` (all CLI commands accept `--data-dir <path>`). File permissions of `0600` are recommended.

In the WeCom Admin Console, locate your Smart Bot, enable WebSocket long-connection mode, and put `botId` and `secret` into `config.json` (see [WeCom Long-Connection Protocol](https://developer.work.weixin.qq.com/document/path/101463)):

- Set `botName` for group chats so leading `@` mentions can be stripped.
- Set `welcome` to `""` to disable the welcome message.
- Set `buttons` to `"text"` to render numbered options instead of template cards.

Verify connectivity or run an interactive local trial:

```sh
node lib/bin/pa-wecom.js check
node lib/bin/pa-wecom.js try
```

| `check` Exit Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Invalid configuration |
| `2` | Invalid credentials |
| `3` | Long-connection mode not enabled |
| `4` | Disconnected by another active connection |
| `5` | Network or subscription failure |

Only one connection is allowed per Bot ID; stop any PA instance using the same bot before running `check` or `try`. `try` binds the first user who messages it during that run: normal messages echo back, and sending "按钮", "流式", "长文", "图片", "文件", "推送", or "慢" triggers the corresponding feature ("推送" waits 20s). Incoming user messages print in the terminal; press `Ctrl-C` to exit.

### Adding to DSH

Build in this directory first, then add it to the same profile as the gateway (e.g. `pa`). This links the plugin into `dsh.profile.bundles`—do not move this directory afterward:

```sh
dsh plugin --profile pa add /absolute/path/to/pa-imgateway/wecom
```

The plugin reads configuration and registers the channel only after `paImGateway` is available. To override the data path, set `config.dataDir` under `pa-imgateway-wecom` in the profile's `cordis.patch.yml`. Missing configuration fields are reported in gateway status.

## Messaging Behavior & Interface Extensions

### Send & Receive Behavior

- **Conversations & Inbound**: DMs use `single:<userid>` and groups use `group:<chatid>`. Inbound messages persist to SQLite first and deliver sequentially per conversation, retrying across restarts if the gateway is temporarily unavailable. Processed message bodies are removed from the inbox while deduplication records stay for at least 7 days.
- **Media & Transcripts**: Downloaded media files are saved under `<data-dir>/media/`. Images, files, and videos map to attachments; voice uses transcripts provided by WeCom. Download timeouts or size-limit hits prompt the user to resend. Media uploads use the official SDK, falling back to generic file upload when content does not match image or voice formats. Docs: [WeCom Receive Messages](https://developer.work.weixin.qq.com/document/path/100719)
- **Chunking & Outbound Idempotency**: Long text splits up to 6,820 UTF-16 code units (`text.length`) and at most 20,480 UTF-8 bytes per chunk. Each outbound `key` is tracked per chunk in its conversation; retries resume from unsent chunks. Normal send timeouts or disconnects after writing return `unknown` and preserve that outcome under the same `key` (the gateway should reuse the same `key` for a logical send).
- **Cards & Text Menu Fallback**: Cards support in-place updates on click or calling `edit` within `sink.action`. When WeCom explicitly rejects a card, the adapter falls back to a numbered text menu (valid for 24 hours, single-use). Docs: [WeCom Events](https://developer.work.weixin.qq.com/document/path/101027) · [Template Cards](https://developer.work.weixin.qq.com/document/path/101032)
- **Advanced Config**: `wsUrl` can target a test server; advanced fields include `typingText`, `timings`, `limits`, and `maxDownloadBytes` (default 100 MiB). See [src/config.ts](src/config.ts).

### Gateway Interface Extensions

`createWeComAdapter(options)` returns a `ChannelAdapter`, and `loadConfig(dataDir)` loads configuration with bundled TypeScript types:

- `OutboundMessage.partial?: boolean` supports streaming placeholders and intermediate edits: pass the full current text each time and omit on the final edit. If a stream cannot be opened, `unsupported` is returned and the same `key` can send the complete answer directly. Streams exceeding the wait timeout attempt finalization, and subsequent final edits push the complete answer proactively.
- `capabilities.editNeedsPartial?: boolean` is `true`, instructing the gateway to terminate streams as described above. Card edits still rely on the 5-second click callback window; ordinary finalized messages cannot be edited in place.
- Capabilities declare receiving `voice`, though only transcript text (placed in `text`) is provided without an audio attachment.
- The gateway conformance test "edit modifies original platform message" does not pass: it attempts to edit a proactively pushed plain message, which WeCom has no API to modify.

## Known Limitations

- **Proactive Push Window**: Requires the user to have messaged the bot in that conversation first. WeCom does not document the exact window duration and returns the same error code for closed windows and rate limits; the adapter infers the cause from whether it has locally observed a user message in that conversation. Docs: [WeCom Error Codes](https://developer.work.weixin.qq.com/document/path/90313)
- **Offline Callbacks & Cleanup**: Missed callbacks while offline and expired attachments depend on whether WeCom redelivers them. Media files and outbound idempotency records are currently retained in the data directory without automatic pruning.
- **Callback Grace Period**: When a callback reply times out, only that callback enters a grace wait up to `ackTimeoutMs`, with late acks handled separately on the existing socket. If an old ack blocks an unwritten finalization, finalization switches to proactive push; if already written with an unknown result, it keeps returning `unknown` until the old ack arrives before retrying with the original stream ID. Other conversations proceed normally.
- **Cards & Platform Limits**: Template cards display at most 6 choices (splitting across cards on send, keeping the first 6 options when editing an existing card). Card and welcome callbacks have short windows, so updates expiring during disconnections cannot be resent. Group attachments and raw voice files are bounded by WeCom platform capabilities.

## Development & Acceptance

```sh
npm run typecheck
npm run build
npm test
npm install --ignore-scripts --prefix ./dsh-runtime @deepseek-ai/dsh@0.2.2-rc.5
npm run test:integration
```

Both unit and integration tests run against a mock WeCom server on loopback. Integration tests launch an isolated DSH profile and mock gateway (`WECOM_DSH_BIN` overrides the DSH CLI entrypoint), using mock credentials and local attachments without loading an LLM. Upstream SDK: [WeCom Node.js SDK](https://github.com/WecomTeam/aibot-node-sdk).

## License

MIT. See [LICENSE](LICENSE).

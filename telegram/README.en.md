<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway-telegram

**Telegram Bot API long-polling channel adapter (`@pa-imgateway/telegram`) for DeepSeek Harness PA**

[简体中文](README.md) · **English**

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Optional_Adapter-0E8A16?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[Overview](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/README.en.md) · [App Assembly](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.en.md) · [Module Docs](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway-telegram.md)

</div>

---

Connects PA to Telegram via Bot API long polling, supporting text, images, voice, files, group topics, approval buttons, typing indicators, progress edits, and streaming replies. Account binding, group filtering, and message routing are handled by `pa-imgateway`.

## Installation & Setup

Requires **Node.js >= 24.9** and a DSH `0.2.2-rc.5` `pa` profile with `paImGateway` enabled. Install dependencies and register the plugin from this repository:

```sh
npm ci --ignore-scripts
dsh plugin --profile pa add "$PWD"
```

The data root resolves in order: plugin `dataDir` -> `PA_DATA_DIR` -> `pa` under DSH home (non-empty `DSH_HOME`, otherwise `~/.dsh`). If plugin config overrides `dataDir`, set `pa_telegram_data_dir` to match:

```sh
pa_telegram_data_dir="${PA_DATA_DIR-${DSH_HOME:-$HOME/.dsh}/pa}"
mkdir -p "$pa_telegram_data_dir/pa-imgateway/telegram"
```

Populate `$pa_telegram_data_dir/pa-imgateway/telegram/config.json` with your `@BotFather` token and a working proxy:

```json
{
  "token": "your @BotFather token",
  "proxy": "socks5h://127.0.0.1:1080",
  "richMessages": "auto"
}
```

Restrict file permissions and run the diagnostic check:

```sh
chmod 600 "$pa_telegram_data_dir/pa-imgateway/telegram/config.json"
npm run doctor -- --data-dir "$pa_telegram_data_dir"
```

`doctor` prints the bot's `@username` and display name, and checks webhook status, group privacy mode, and the resolved proxy. After starting the PA channel, open a DM with that bot, click **Start**, and follow the pairing prompt. Only one long-polling instance can run per bot; PA clears any existing webhook on startup while keeping pending updates.

### Proxy & Rich Message Options

| Field | Behavior |
| --- | --- |
| `proxy` | Supports HTTP, HTTPS, and SOCKS5 (with optional auth); SOCKS resolves target hostnames on the proxy. Config and env vars also accept `host:port` (treated as HTTP proxy). When omitted or empty, falls back through `TELEGRAM_PROXY`, `HTTPS_PROXY` / `https_proxy`, `ALL_PROXY` / `all_proxy`, skipping loopback and `NO_PROXY` hosts. Set `"direct"` to force direct connections. |
| `apiRoot` | Optional self-hosted Bot API endpoint; defaults to the official Telegram API. |
| `richMessages` | `auto` (default), `always`, or `off`. `auto` uses rich messages for headings, tables, and task lists; long plain text splits into normal messages up to 4,096 UTF-16 code units each. Editing an existing rich message prefers keeping rich formatting. |

## Runtime Behavior

- **State & Ledger**: SQLite persists polling offsets, button mappings, the outbound ledger, and edit groups. For a given `key`, if all chunks are confirmed unsent, the latest payload is used; on partial delivery, only confirmed-unsent chunks from the original plan are sent; if all delivered, original message IDs are reused. On `unknown`, verify in chat first. The ledger normally retains 14 days and prunes entries older than 7 days first when count exceeds 10,000.
- **Edit Groups**: Retained for 30 days. Within retention, editing the first message can reuse or delete trailing text chunks. Captions on unfamiliar media messages can also be edited, while trailing chunks can only be located via local records.
- **Connection Reuse & Timeouts**: Polling, edits, button acks, typing indicators, and file downloads reuse direct or proxy sockets (idle sockets kept up to ~30s) and retry once on a new socket upon disconnect; each new message sends on an independent connection. Button ack and typing timeouts are capped at 10s and 5s respectively, bounded by `requestTimeoutMs`.
- **Attachments & Media Groups**: Inbound attachments are stored under `<state-dir>/files/` (retention currently managed by the user). Per-attachment limits are 20 MB download and 50 MB upload. Total transfer timeout is `requestTimeoutMs * 4` plus estimated transfer time at 50 KiB/s (very slow transfers may still time out). When Telegram disconnects, attachments remain queued and resume after recovery. Media groups exceeding the merge window or Telegram's 100-item batch cap may deliver split.
- **Acknowledgment**: Updates are acknowledged after gateway processing completes. If the process exits between completion and the SQLite commit, the same inbound message may be redelivered with the same message ID.

## Known Limitations

- Not yet run against real Telegram or a real proxy; complete [Real-Device Checklist](docs/real-device-checklist.md) before production use.
- Telegram draft-style typing and "Stop generating" button are unavailable (the gateway interface lacks matching primitives); replies update progressively by editing the same message.
- When editing long content requires sending new trailing messages and that send returns `unknown`, gateway retries may produce a duplicate trailing message.
- Downloaded attachments are not automatically pruned.
- Long content containing headings, tables, or task lists sent directly may produce a single rich message exceeding 4,096 characters.
- Messages from other bots are ignored; forwarded origins are prepended to the message text.

## Verification & Testing

```sh
npm test
npm run typecheck
```

Verified on Node `24.9.0` and `25.x` using a fake Bot API and loopback proxy. The gateway conformance suite loads from `../gateway/packages/conformance/src/index.ts` by default, or set `PA_CONFORMANCE_SUITE` to its entry file; in standalone checkouts, missing suite prints a skip reason and remaining tests still run.

Remotely verified plugin installation and loading against real DSH `0.2.2-rc.5` (with a mock IM gateway) and integrated pairing/reply flows with the gateway dev build (fake Telegram, fake model) on Node `24.9.0` and `25.8.1`. See [Delivery Report](docs/delivery-report.md). Real Telegram client rendering, group permissions, and live network paths remain to be tested.

## License

MIT. See [LICENSE](LICENSE).

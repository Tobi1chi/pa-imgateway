<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway-weixin

**Direct WeChat ClawBot (iLink) channel adapter (`@pa-imgateway/weixin`) for DeepSeek Harness PA**

[简体中文](README.md) · **English**

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Unverified_on_Device-D97706?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[Overview](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/README.en.md) · [App Assembly](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.en.md) · [Module Docs](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway-weixin.md)

</div>

---

Connects PA directly to the WeChat backend via the official ClawBot (iLink) protocol without requiring OpenClaw. Implements the `ChannelAdapter` interface of `pa-imgateway` and can be tested standalone or loaded as a DSH plugin.

> [!WARNING]
> **Not verified on real WeChat.** Before installing, read [Compliance & Feasibility](docs/compliance.md); after installing, walk through [Real-Device Checklist](docs/real-device-checklist.md).

## Capabilities

- **QR Code Login**: Terminal QR code and PIN support for self or another user (another user requires real-name verification first). Once logged in, an already-running channel attaches automatically without restarting.
- **Inbound**: Text, images, voice (WeChat's built-in transcript placed in attachment `transcript`; audio converted to WAV), files, videos, and quoted messages.
- **Outbound**: Text (long text splits automatically without breaking code blocks), images, and files (voice is sent as a file), plus typing indicators.
- **Numbered Choice Fallback**: Without native buttons, options use "Reply 1 / 2". Multiple pending questions continue sequentially (3 / 4...), or reply by quoting the target message.
- **Resilience & Ledger**: Auto-reconnects on drop without loss or duplication across restarts; outbound ledger ensures the same `key` only sends missing parts and explicitly reports send-window status and failure reasons.

## Installation & Login

Requires **Node.js >= 24.9** and **DSH `0.2.2-rc.5`** (with `pa-imgateway` installed first). Run inside this repository:

```sh
npm ci --ignore-scripts
dsh plugin --profile pa add "$PWD"
```

Log in via the CLI (`--pin` requests PIN display on the phone):

```sh
PA_DATA_DIR=<data-dir> node bin/pa-weixin.ts login
```

| CLI Subcommand (`node bin/pa-weixin.ts`) | Purpose |
| --- | --- |
| `login [--pin]` | QR code login (`--pin` shows PIN on phone) |
| `status` | Show current channel and login status |
| `logout` | Log out |
| `trial` | Standalone real-device trial without DSH (stop any running channel first) |
| `trial --report` | Generate a trial report |
| `push <text>` | Proactively send a test message (stop any running channel first) |

## Configuration

Works with zero configuration. To customize, create `<data-dir>/pa-imgateway/weixin/config.json` (`0600` permissions):

| Key | Default | When to Adjust |
| --- | --- | --- |
| `receiptless` | `"unknown"` | Set to `"ok"` if real testing shows WeChat omits message IDs while the phone still receives messages |
| `maxTextLength` | `2000` | Increase to split into fewer chunks (each chunk consumes send quota) |
| `windowCooldownMs` | `600000` | Cooldown before retrying after the send window closes (ms) |
| `botAgent` | `PA-Weixin/0.1.0 DSH/0.2.2-rc.5` | Accurate client identifier |
| `mediaRetentionDays` | `30` | Days to retain inbound attachments (`0` disables pruning) |

See [Design Doc](docs/design.md) for all keys. Login credentials are stored in `account.json` (`0600`) in the same directory—**do not delete it**, as reports indicate rebinding may fail once lost.

## Known Limitations

- **Unreliable Proactive Push**: WeChat rejects messages after user inactivity. Public reports range from 2 minutes to 24 hours with no official threshold, so capabilities declare `window` without an hour count; some reports also cite a ~10-reply limit per user message. Closed windows return `window-closed` and recover when the user sends a message.
- **False-Positive Send Responses**: Since August 2026, many accounts return `ret:0` without a message ID and nothing arrives on the phone. Defaults to reporting `unknown` instead of success.
- **Risk-Control Binding Block**: If the phone reports a runtime-environment risk warning, there is no self-service fix—do not scan QR codes repeatedly.
- **Missing Platform Primitives**: WeChat bots do not support group chats, buttons, editing sent messages, or sending voice bubbles.
- **Duplicate File Key Bug**: WeChat may return the wrong decryption key when the same file is sent repeatedly (upstream `#193`); when decryption fails, the user is prompted to rename and resend.
- **Unknown `client_id` Deduplication**: Calling `send` again with the same `key` after `unknown` resends the message; because WeChat's `client_id` deduplication behavior is unknown, `idempotentSend` is not declared.
- **Short Numeric Replies**: Short owner replies matching `"1"`, `"2"`, or an option label within 24 hours are interpreted as answering an open question.
- **Source-Only Exports**: The package exports TypeScript source and only supports local directory linking; compile before publishing to npm.

## Testing & Reports

```sh
npm test
```

Run real DSH integration tests (mock WeChat backend + mock gateway; excluded from `npm test`; add `DSH_BASE=1` to also load `dsh-base`):

```sh
DSH_BIN=<dsh-entrypoint> node --test test/integration/dsh.test.mjs
```

See [Delivery Report](reports/delivery.md) for test results, unverified items, and open decisions.

## License

MIT. See [LICENSE](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for Tencent third-party MIT notices.

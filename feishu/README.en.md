<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-imgateway-feishu

**Feishu / Lark channel adapter (`@pa-imgateway/feishu`) for DeepSeek Harness PA**

[简体中文](README.md) · **English**

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Optional_Adapter-0E8A16?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[Overview](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/README.en.md) · [App Assembly](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.en.md) · [Module Docs](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-imgateway-feishu.md)

</div>

---

Adds a Feishu / Lark bot adapter to PA, supporting text, images, voice, and files, group `@` mentions, quote or thread replies, and approval buttons routed to PA. Once loaded in DeepSeek Harness (DSH), the `paImGateway` service manages channels, owner pairing, and message routing.

## Installation & Setup

Requires **Node.js >= 24.9**, **DSH `0.2.2-rc.5`**, and the loaded `paImGateway` host plugin. Run inside this repository:

```sh
npm install --ignore-scripts
npm run build
dsh plugin --profile pa add "$PWD"
dsh --profile pa --dump-config
dsh --profile pa
```

Add your app credentials to `$PA_DATA_DIR/pa-imgateway/feishu/config.json` (when `PA_DATA_DIR` is unset, the DSH bundle uses `pa` under the current `DSH_HOME`). Missing configuration is reported in channel status; restart DSH after updating the file:

```json
{
  "appId": "cli_your_app_id",
  "appSecret": "your_app_secret",
  "domain": "feishu"
}
```

Set file permissions to `0600`. DM the bot to obtain a pairing code, then run `pa-imgateway pair <code>` against the same PA data directory. For app creation, permission setup, and real-device acceptance steps, see [Setup Checklist](docs/setup-checklist.md).

## App Permissions

Enable the required bot-identity scopes under Permissions & Scopes in the Feishu Developer Console, then create a version and publish it. Scopes below are based on official Feishu docs:

| Level | Recommended Scope & Purpose | Official Docs |
| --- | --- | --- |
| Required | `im:message.p2p_msg:readonly` — receive DMs and pairing messages (`im:message.p2p_msg` also works). | [Receive Messages](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) |
| Required | `im:message:send_as_bot` — send and reply as bot (`im:message` or legacy `im:message:send` also accepted). | [Send Message](https://open.feishu.cn/document/server-docs/im-v1/message/create) · [Reply Message](https://open.feishu.cn/document/server-docs/im-v1/message/reply) |
| Required for inbound media | `im:message:readonly` — download images, files, and voice from messages (`im:message.history:readonly` or `im:message` also accepted). | [Get Message Resource](https://open.feishu.cn/document/server-docs/im-v1/message/get-2) |
| Required for outbound media | `im:resource` — upload images and files (`im:resource:upload` also works). | [Upload Image](https://open.feishu.cn/document/server-docs/im-v1/image/create) · [Upload File](https://open.feishu.cn/document/server-docs/im-v1/file/create) |
| Optional | `im:message.group_at_msg:readonly` — receive group `@bot` messages (`im:message.group_at_msg` also works). | [Receive Messages](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) |
| Omissible | Editing text and updating cards are covered by `im:message:send_as_bot`, so `im:message:update` can be omitted (`im:message` is also accepted). | [Update Message](https://open.feishu.cn/document/server-docs/im-v1/message/update) · [Patch Message Card](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch) |
| Optional | `im:message.reactions:write_only` — add and remove the "Typing" reaction (`im:message` also works). | [Create Reaction](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create) · [Delete Reaction](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/delete) |
| Optional | `im:message.urgent` — enable in-app urgent buzz for approvals (legacy `im:message.urgent:app_send` also works). | [In-App Buzz](https://open.feishu.cn/document/server-docs/im-v1/buzz-messages/urgent_app) |
| No scope | Retrieve the bot's Open ID. Bot capability must be enabled and published. | [Get Bot Info](https://open.feishu.cn/document/ukTMukTMukTM/uAjMxEjLwITMx4CMyETM) |

When permissions are missing, `pa-imgateway status` displays the recommended scope beside "Connected" and clears the hint once the operation succeeds. Missing download scopes also send setup guidance to PA; after publishing a new app version, resend the original attachment message. DSH logs only record the failing operation name, Feishu error code, and HTTP status or network error code, omitting request bodies, credentials, and raw Feishu error descriptions.

## Optional Configuration

| Field | Behavior & Default |
| --- | --- |
| `domain` | Default `feishu`. Use `lark` for international Lark, or a custom HTTP(S) base URL for a local mock server. |
| `account` | Account identifier (defaults to App ID). Included in deduplication IDs and send records; keep stable for a given app. |
| `render` | Default `auto`: short plain text uses bubbles; Markdown, notices, approvals, and buttons use cards. `card` forces cards; `text` prefers bubbles. Messages with buttons or `partial: true` always use cards. |
| `threads` | Default `quote`. `thread` sends quoted replies into threads. The host can also set `inThread` per message. |
| `typingEmoji` | Default `Typing`. Adds a reaction to the latest user message delivered to the host in that conversation; removed on reply or after 60s. Set `false` to disable. |
| `card.style` | `detail` (default) displays full approval fields and a grey timeout note; `compact` collapses approval details into an expandable panel with a one-line summary and action buttons. |
| `urgent` | Default `off`. `app` enables in-app buzz for approval messages when a direct user Open ID, known DM target, or current group reply target is available. |
| `maxDownloadBytes` | Local cap per inbound attachment, default 100 MB (104,857,600 bytes). Feishu also enforces platform limits. |
| `rateLimits.conversationQps` / `rateLimits.appQps` | Outbound rate limits, defaulting to 5/s per conversation and 50/s per app. Reports wait duration to the host on Feishu rate limits. |

See [Card Examples](examples/cards/README.md) for the eight sample cards, styles, and preview workflow (`npm run cards` regenerates them from render functions). Reply cards omit header bars, notices may use a light header, and approval buttons sit side-by-side at equal width. Feishu clients 7.20+ support Card JSON 2.0.

Long messages split preferentially on paragraph, line, and code-block boundaries, with buttons on the final text chunk followed by attachments one by one. Advertised `maxTextLength` is 6,000 UTF-16 code units per chunk. Post-serialization limits of 140,000 bytes (bubble) and 27,000 bytes (card) leave margin under Feishu's ~150 KB and 30 KB limits. Docs: [Send Message](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US) · [Card JSON 2.0](https://open.feishu.cn/document/feishu-cards/card-json-v2-breaking-changes-release-notes?lang=en-US)

## Reliability & Transport

- **Inbound Queue**: SDK callbacks commit events to the `feishu.sqlite` WAL queue before acknowledging Feishu (returning HTTP 500 on write failure so the platform retries). Button clicks immediately display "Received" once persisted; PA reports the final outcome later. The interface's Section 6 "ack after host resolves" contract is fulfilled by the local persistent queue retrying to meet Feishu's ~3s ack window. Workers download attachments and deliver to the host sequentially per conversation, retrying host errors in the background across restarts without blocking other conversations. Dedup records stay at least 7 days after host success. If the process crashes between host success and queue update, the host may receive the same ID again. Docs: [Node.js SDK Events](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/server-side-sdk/nodejs-sdk/handling-events) · [Callback Overview](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/callback-overview)
- **Outbound Idempotency**: One `key` identifies one logical message. The queue stores per-chunk send intents, upload keys, and message IDs; retries reuse original content and resume only incomplete chunks. Returns `unknown` when the server may have sent the message, retrying with the same key and Feishu UUID within 1 hour; if unconfirmed past 1 hour, check the chat first (the adapter retains the unknown record). Explicit connection failures return `network`. Docs: [Send Message](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US)
- **Reused-Socket Recovery**: If Node marks a socket as reused ([`request.reusedSocket`](https://nodejs.org/download/release/latest-v24.x/docs/api/http.html#requestreusedsocket)) and resets or hangs up before receiving a response, allowlisted requests retry immediately once on a fresh connection. Retry failures follow normal error mapping, and send intents remain bound by the 1-hour dedup window. Timeouts, rate limits, business errors, post-response errors, initial-connection failures, and post-shutdown requests follow standard handling.
- **Retry Allowlist**: GET and token fetches are repeatable. Sends and replies reuse the original UUID; edits resend the identical full payload; uploads re-encode multipart (at most one extra invisible asset). Adding the same reaction by the same bot to the same message is repeatable; deleting a reaction treats "already gone" as success. In-app buzz, sends/replies without a UUID, and other writes try once.
- **Attachments**: Image-only, file-only, voice-only, and video-only messages deliver empty text to the host (allowing voice-only messages to use transcripts directly); download errors are explained in body text. All unuploaded attachments are checked and uploaded before publishing text. Unreadable or oversized files return `unsupported`; upload network errors are safe to retry. Size hints use 1 MB = 1,048,576 bytes and 1 KB = 1,024 bytes; values under 1 MB show KB to one decimal place without trailing `.0`.
- **Transfer Timeouts**: Standard calls default to 5s. Uploads, downloads, and response waits detect stalls via `timeouts.stallMs` (default 30s; configurable via adapter options or DSH `pa-imgateway-feishu` plugin config) using Node socket read/write activity and write-queue drainage. Each transfer also has a total cap of `max(stallMs, 60s + 10s * ceil(MiB))`, using response Content-Length or `maxDownloadBytes` for downloads. Download stalls retry at most once; upload stalls return `network` before text is sent.
- **Slow-Download Indicator**: After ~1s downloading an attachment, adds the "Typing" reaction to the original message (DMs and `@bot` group messages), removing it on reply or after 60s (`typingEmoji: false` disables). Adds `.ogg` to voice lacking an extension and type-based extensions to images.
- **Disk & Cleanup**: Attachments live in `files/<queue-seq>/`. Hourly cleanup deletes attachment directories and dedup records 7 days after successful delivery while retaining undelivered items. Shutdown cleans interrupted temp files; startup cleans leftover `.partial` files. Migrate the entire data directory together, and run only one adapter instance per app and data directory.

## Known Limitations

- **Streaming Replies**: Begins with an editable `partial: true` card, sends intermediate updates with `partial: true`, and omits or sets `false` on the final edit. Currently uses card PATCH (max 5/s per message; pending intermediate states coalesce with finalization prioritized). Unknown edit outcomes wait ~1s and 2s and retry with the latest pending payload; consecutive failures do not block subsequent edits. CardKit streaming API is not yet implemented. Plain/rich text supports at most 20 edits within Feishu's time window. Docs: [Patch Card](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch) · [Update Message](https://open.feishu.cn/document/server-docs/im-v1/message/update)
- **Rich Content Placeholders**: Stickers, locations, contact cards, and merged forwards render as text placeholders. External Markdown images show alt text; tables past the first five convert to code blocks. Downloaded voice remains raw Ogg/Opus audio.
- **Sequential Downloads**: Attachments download in conversation delivery order; later messages in the same conversation wait while other conversations proceed. 1 GB chunked downloads, background downloads, and byte-range resume are not implemented; restarting mid-download restarts from scratch.
- **Verification Scope**: The mock server verifies real SDK WebSocket and HTTP behavior, and real DSH integration tests use isolated fake Feishu and fake model servers. Real Feishu/Lark tenants and mobile card rendering must still be verified against [Setup Checklist](docs/setup-checklist.md).

## Development & Testing

```sh
npm run typecheck
npm run build
npm test
node --test test/render.test.ts
```

- `npm test` runs fake-Feishu and card tests; HTTP/HTTPS connection tests generate ephemeral self-signed certs via `openssl` trusted only by the test process. When `../gateway/packages/conformance` is present alongside, it also runs the host conformance suite.
- `npm run test:integration` launches real DSH `0.2.2-rc.5` with the real host and Feishu plugin (build this package and `@pa-imgateway/dsh` first). It reads `../gateway` by default; override with `PA_TEST_HOST` for a built host snapshot and `PA_TEST_DSH_NODE_MODULES` for DSH's `node_modules` directory. Each run uses isolated DSH and PA data directories under `.tmp/` with Feishu and model requests routed to loopback.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

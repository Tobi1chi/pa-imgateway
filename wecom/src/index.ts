import { Cards } from "./cards.ts";
import { resolveOptions, type Options, type WeComAdapterOptions } from "./config.ts";
import { Delivery, stopped } from "./delivery.ts";
import { Inbox, address } from "./inbox.ts";
import { Outbox } from "./outbox.ts";
import { command, type IncomingFrame } from "./protocol.ts";
import { Store, hour } from "./store.ts";
import { Streams } from "./streams.ts";
import { maxTextLength, partialText } from "./text.ts";
import type { ChannelAdapter, ChannelSink } from "./types.ts";
import { Wire } from "./wire.ts";

export { loadConfig } from "./config.ts";
export type { WeComAdapterOptions } from "./config.ts";
export type * from "./types.ts";

class RunningAdapter {
  store: Store;
  wire: Wire;
  inbox: Inbox;
  delivery: Delivery;
  streams: Streams;
  cards: Cards;
  options: Options;
  incoming = new AbortController();
  outgoing = new AbortController();
  prune: ReturnType<typeof setInterval>;

  constructor(options: Options, sink: ChannelSink) {
    this.options = options;
    this.store = new Store(options.dataDir, options.botId);
    this.wire = new Wire(options, {
      receive: frame => this.receive(frame),
      state: state => {
        try {
          sink.state(state);
        } catch {
          options.log("warn", "网关未能接收企业微信连接状态。");
        }
      },
    });
    this.inbox = new Inbox(options, this.store, sink, this.incoming.signal);
    this.delivery = new Delivery(this.store, this.wire, options, this.outgoing.signal);
    const outbox = new Outbox(this.store, options, this.delivery);
    this.streams = new Streams(outbox, this.delivery, this.store, options);
    this.cards = new Cards(this.store, this.inbox, this.delivery, options,
      m => this.streams.serial.run(m.conversation, () => this.streams.send(m)));
    this.prune = setInterval(() => this.store.prune(), hour);
    this.prune.unref();
  }

  start() {
    this.wire.start();
    this.inbox.restore();
    this.cards.restore();
    this.streams.restore();
  }

  receive(frame: IncomingFrame) {
    if (this.incoming.signal.aborted || !frame.body || !frame.headers?.req_id) return;
    const received = Date.now();
    if (frame.cmd === "aibot_msg_callback") {
      this.inbox.receive(frame, received);
      return;
    }
    switch (frame.body.event?.eventtype) {
      case "enter_chat": {
        if (!this.options.welcome) break;
        const info = address(frame.body, this.options, received, frame.headers.req_id);
        if (!info || !this.store.transaction(() => {
          if (!this.store.receive({ ...info, lane: "action", received }, {})) return false;
          this.store.done(info.id);
          return true;
        })) break;
        void this.delivery.frame(info.conversation, { msgtype: "text", text: { content: partialText(this.options.welcome) } }, {
          cmd: command.welcome, reqId: frame.headers.req_id,
          waitMax: Math.min(4_950, this.options.timings.rateWaitMaxMs),
          beforeWrite: () => !this.incoming.signal.aborted && Date.now() < received + 5_000,
        }).then(result => {
          if (!result.ok && !this.incoming.signal.aborted) this.options.log("warn", "企业微信欢迎语未获确认。");
        }).catch(() => {
          if (!this.incoming.signal.aborted) this.options.log("error", "企业微信欢迎回调处理失败。");
        });
        break;
      }
      case "template_card_event":
        this.cards.receive(frame, received);
        break;
    }
  }

  async stop() {
    this.incoming.abort();
    this.cards.stop();
    clearInterval(this.prune);
    try {
      await this.streams.stop();
    } finally {
      this.outgoing.abort();
      this.wire.stop();
      this.store.db.close();
    }
  }
}

export function createWeComAdapter(options: WeComAdapterOptions): ChannelAdapter & Required<Pick<ChannelAdapter, "typing" | "edit">> {
  const config = resolveOptions(options);
  let running: RunningAdapter | undefined;
  let stopping: Promise<void> | undefined;
  return {
    id: "wecom",
    capabilities: {
      markdown: true, buttons: true, edit: true, typing: true, threads: false,
      inbound: ["text", "image", "voice", "file"], outbound: ["text", "image", "voice", "file"],
      maxTextLength, proactive: { mode: "unknown" }, idempotentSend: true, editNeedsPartial: true,
    },
    async start(sink) {
      if (stopping) await stopping;
      if (running) return;
      running = new RunningAdapter(config, sink);
      running.start();
    },
    async stop() {
      if (stopping) return stopping;
      if (!running) return;
      const current = running;
      running = undefined;
      stopping = current.stop().finally(() => { stopping = undefined; });
      return stopping;
    },
    async send(m) {
      const run = running;
      if (!run) return stopped();
      return run.streams.serial.run(m.conversation, () => run.streams.send(m));
    },
    async edit(conversation, id, m) {
      const run = running;
      if (!run) return stopped();
      // Card edits bypass the conversation's delivery queue to honor the five-second callback.
      if (!run.streams.get(id)) return run.cards.edit(conversation, id, m);
      return run.streams.serial.run(conversation, () => run.streams.edit(conversation, id, m));
    },
    async typing(conversation) {
      const run = running;
      if (!run) return;
      try {
        await run.streams.serial.run(conversation, () => run.streams.typing(conversation));
      } catch {
        config.log("warn", "企业微信暂时无法显示正在处理。");
      }
    },
  };
}

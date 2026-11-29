import { boundedSend, type Outbound } from "./outbound.ts";
import { enqueue, parse, routeOf, type Destination, type Job, type Receipt, type Store } from "./store.ts";
import type { ChannelHost, HostConfig, OutboundMessage } from "./types.ts";

interface Turn {
  destination?: Destination;
  agentmsg: boolean;
  began: number;
  text: string;
  rendered?: string;
  lastUpdateAt?: number;
  streaming: boolean;
  ended: boolean;
  suppressed: boolean;
  segment: number;
  messageIds: string[];
  first?: ReturnType<typeof setTimeout>;
  edits?: ReturnType<typeof setInterval>;
  typing?: ReturnType<typeof setInterval>;
  pending?: Promise<void>;
  prior?: Promise<void>;
}

type Begin = Parameters<ChannelHost["relay"]["begin"]>[0];
const interrupted = "（说到一半断了）";

export class Relay {
  readonly turns = new Map<string, Turn>();
  readonly store: Store;
  readonly config: HostConfig;
  readonly outbound: Outbound;
  readonly now: () => number;
  readonly submit: (job: Job) => Promise<unknown>;
  constructor(store: Store, config: HostConfig, outbound: Outbound, now: () => number, submit: (job: Job) => Promise<unknown>) {
    this.store = store;
    this.config = config;
    this.outbound = outbound;
    this.now = now;
    this.submit = submit;
  }

  recover() {
    const drafts = this.store.all<Receipt & { payload: string }>(`SELECT r.*,o.payload FROM receipt r JOIN outbox o USING(key)
      WHERE json_extract(o.payload,'$.ephemeral')=1 AND o.key LIKE 'relay:%:stream%'
      AND NOT EXISTS (SELECT 1 FROM outbox f WHERE json_extract(f.payload,'$.finalizes')=r.key
        OR f.key=substr(r.key,1,length(r.key)-7))`);
    for (const draft of drafts) {
      const text = parse<Job>(draft.payload).text.replace(/…$/, "");
      enqueue(this.store, this.interruption(draft, text), this.now());
    }
  }

  begin({ turnId, messageIds, previousText, suppress }: Begin) {
    const previous = this.turns.get(turnId);
    if (previous?.ended || this.store.get("SELECT 1 FROM outbox WHERE key=?", `relay:${turnId}`)) return;
    const newIds = messageIds.filter(id => !previous?.messageIds.includes(id));
    if (previous && !newIds.length && !suppress) return;
    const id = newIds.at(-1) ?? messageIds.at(-1);
    const source = suppress || id === undefined ? undefined : this.store.inboundSource(id);
    if (!suppress && id !== undefined && !source) this.outbound.log("warn", "找不到通道回复对应的入站记录");
    const destination = source?.destination;
    const turn: Turn = {
      destination, agentmsg: source?.dispatch === "agentmsg", began: this.now(), text: "",
      streaming: !!destination && this.config.relay.streaming === "auto",
      ended: false, suppressed: !!suppress || (id !== undefined && !destination), segment: previous ? previous.segment + 1 : 0,
      messageIds: [...(previous?.messageIds ?? []), ...newIds],
    };
    if (previous) {
      previous.ended = true;
      this.clear(previous);
      const rotate = async () => {
        if (previousText && !previous.suppressed) {
          await this.complete(turnId, previous, previousText, `relay:${turnId}:part:${previous.segment}`);
        } else {
          await previous.pending;
          if (this.outbound.signal.aborted) return;
          const draft = this.streamReceipt(turnId, previous);
          if (draft) await this.submit(this.interruption(draft, ""));
        }
      };
      const rotated = rotate().catch(() => this.outbound.log("warn", "前一段通道回复暂未保存"));
      turn.prior = Promise.all([previous.prior, rotated]).then(() => {});
    }
    this.turns.set(turnId, turn);
    if (turn.streaming) {
      turn.first = setTimeout(() => this.update(turnId, turn), this.config.relay.streamFirstMs);
      turn.first.unref();
      turn.edits = setInterval(() => this.update(turnId, turn), Math.max(1, this.config.relay.streamEveryMs));
      turn.edits.unref();
    }
    if (destination && this.config.typing) {
      const typing = () => {
        const entry = this.outbound.adapters.get(destination.channel);
        if (entry?.state === "connected" && entry.adapter.capabilities.typing && entry.adapter.typing) {
          void Promise.resolve().then(() => entry.adapter.typing!(destination.conversation)).catch(() => {});
        }
      };
      typing();
      turn.typing = setInterval(typing, 5000);
      turn.typing.unref();
    }
  }

  delta(turnId: string, text: string) {
    const turn = this.turns.get(turnId);
    if (turn && !turn.ended) turn.text = text;
  }

  private streamKey(turnId: string, turn: Turn) {
    return `relay:${turnId}:stream${turn.segment ? ":" + turn.segment : ""}`;
  }

  private streamReceipt(turnId: string, turn: Turn) {
    return this.store.get<Receipt>("SELECT * FROM receipt WHERE key=? ORDER BY rowid LIMIT 1", this.streamKey(turnId, turn));
  }

  private interruption(draft: Receipt, text: string): Job {
    return {
      key: `${draft.key}:interrupted`, text, urgent: true, direct: true, destination: routeOf(draft), bypassWindow: true,
      finalizes: draft.key, edit: { messageId: draft.messageId, suffix: interrupted },
      presentation: { kind: "reply" },
    };
  }

  private update(turnId: string, turn: Turn) {
    if (!turn.streaming || turn.ended || turn.pending || !turn.text || turn.text === turn.rendered
      || this.now() - turn.began < this.config.relay.streamFirstMs) return;
    if (turn.lastUpdateAt !== undefined && this.now() - turn.lastUpdateAt < this.config.relay.streamEveryMs) return;
    const destination = turn.destination!;
    const entry = this.outbound.adapters.get(destination.channel);
    if (entry?.state !== "connected" || !entry.adapter.capabilities.edit || !entry.adapter.edit) return;
    const text = turn.text + "…";
    if (text.length > entry.adapter.capabilities.maxTextLength) { turn.streaming = false; return; }
    const receipt = this.streamReceipt(turnId, turn);
    const key = this.streamKey(turnId, turn);
    turn.lastUpdateAt = this.now();
    turn.pending = (async () => {
      if (receipt) {
        await this.outbound.inLane(destination, false, Number.MAX_SAFE_INTEGER, async () => {
          if (turn.ended || this.outbound.signal.aborted) return;
          const adapter = this.outbound.adapters.get(destination.channel)?.adapter;
          if (!adapter?.edit) return;
          this.store.run("UPDATE outbox SET payload=json_set(payload,'$.text',?) WHERE key=?", text, key);
          const message: OutboundMessage = { key: `${key}:edit`, conversation: destination.conversation, text, partial: true };
          await boundedSend(() => adapter.edit!(destination.conversation, receipt.messageId, message),
            this.outbound.signal, this.config.delivery.sendTimeoutMs);
        });
      } else {
        await this.submit({ key, text, partial: true, urgent: false, direct: true, ephemeral: true,
          destination, presentation: { kind: "reply" } });
        if (!this.outbound.signal.aborted && !this.streamReceipt(turnId, turn)) turn.streaming = false;
      }
      turn.rendered = text.slice(0, -1);
    })().catch(() => this.outbound.log("warn", "流式回复暂未更新")).finally(() => { turn.pending = undefined; });
  }

  async end(turnId: string, finalText: string, opts?: { failed?: boolean }) {
    const turn = this.turns.get(turnId);
    if (turn?.ended) return;
    if (turn) {
      turn.ended = true;
      this.clear(turn);
      await this.complete(turnId, turn, finalText, `relay:${turnId}`, opts?.failed);
      await turn.prior;
      this.turns.delete(turnId);
    } else if (finalText && !this.outbound.signal.aborted) {
      await this.submit({ key: `relay:${turnId}`, text: finalText, urgent: false, presentation: { kind: "reply" } });
    }
  }

  private async complete(turnId: string, turn: Turn, finalText: string, key: string, failed?: boolean) {
    // Persist the final reply immediately when there is no preview still being sent.
    if (this.outbound.signal.aborted || turn.suppressed) return;
    let receipt = this.streamReceipt(turnId, turn);
    if (turn.pending && !receipt) {
      await turn.pending;
      if (this.outbound.signal.aborted) return;
      receipt = this.streamReceipt(turnId, turn);
    }
    const text = finalText || (receipt ? turn.text : "") ||
      (failed && turn.destination && !turn.agentmsg ? "刚才出了点岔子，没弄成。你再说一遍我重试？" : "");
    if (!text) {
      if (receipt) await this.submit(this.interruption(receipt, ""));
      return;
    }
    const destination = turn.destination;
    await this.submit({
      key, text, urgent: false, destination, retryFirst: !!destination,
      ...(receipt && destination ? { edit: { messageId: receipt.messageId, fallback: false }, finalizes: receipt.key } : {}),
      presentation: { kind: "reply" },
    });
  }

  private clear(turn: Turn) {
    clearTimeout(turn.first);
    clearInterval(turn.edits);
    clearInterval(turn.typing);
  }

  async stop() {
    for (const turn of this.turns.values()) {
      turn.ended = true;
      this.clear(turn);
    }
    await Promise.all([...this.turns.values()].flatMap(turn => [turn.pending, turn.prior]));
    this.turns.clear();
  }
}

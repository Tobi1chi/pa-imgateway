import { fail as invariantFailure } from "node:assert/strict";
import type { Options } from "./config.ts";
import { address, type Inbox } from "./inbox.ts";
import { command, type IncomingFrame } from "./protocol.ts";
import type { Store } from "./store.ts";
import { clip } from "./text.ts";
import type { Button, OutboundMessage, SendResult } from "./types.ts";
import { type Delivery, failure, publicResult } from "./delivery.ts";

// The bus limits application button IDs to 40 ASCII characters.
export const placeholderKey = "__pa_wecom_card_placeholder_not_an_action__";

export interface Card {
  id: string;
  conversation: string;
  key: string;
  title: string;
  subtitle: string;
  buttons: Button[];
}

export function cardCopy(m: OutboundMessage) {
  const { text, presentation } = m;
  const title = presentation?.title;
  const separator = /\r?\n[ \t]*\r?\n/.exec(text);
  const first = separator ? text.slice(0, separator.index) : text;
  if (!title || (presentation.kind !== "approval" && presentation.kind !== "notice") || first.trim() !== title) {
    return { subtitle: text, overflow: false };
  }
  if (clip(title, 26) !== title) return { subtitle: text, overflow: clip(text, 112) !== text };
  return { subtitle: separator ? text.slice(separator.index + separator[0].length) : "", overflow: false };
}

interface Click {
  id: string;
  taskId: string;
  reqId: string;
  user: string;
  conversation: string;
  label: string;
  received: number;
  used: boolean;
}

export function templateCard(id: string, title: string, subtitle: string, buttons: Button[], placeholder = "已处理") {
  const styles = { primary: 1, default: 2, danger: 3 };
  return {
    card_type: "button_interaction",
    main_title: { title: clip(title || "请选择", 26) },
    ...(subtitle && { sub_title_text: clip(subtitle, 112) }),
    button_list: buttons.length ? buttons.slice(0, 6).map(button => ({
      text: clip(button.label || button.id, 10), style: styles[button.style ?? "default"], key: button.id,
    })) : [{ text: clip(placeholder, 10), style: 2, key: placeholderKey }],
    task_id: id,
  };
}

export class Cards {
  store: Store;
  options: Options;
  inbox: Inbox;
  delivery: Delivery;
  sendText: (m: OutboundMessage) => Promise<SendResult>;
  timers = new Map<string, ReturnType<typeof setTimeout>>();
  running = true;

  constructor(store: Store, inbox: Inbox, delivery: Delivery, options: Options, sendText: Cards["sendText"]) {
    this.store = store;
    this.inbox = inbox;
    this.delivery = delivery;
    this.options = options;
    this.sendText = sendText;
  }

  restore() {
    for (const click of this.store.list<Click>("click-window")) {
      if (!click.used && click.received + 5_000 > Date.now()) this.schedule(click);
    }
  }

  receive(frame: IncomingFrame, received: number) {
    const body = frame.body ?? invariantFailure("Expected frame.body");
    const data = body.event?.template_card_event ?? body.event;
    const buttonId = data?.event_key;
    const taskId = data?.task_id;
    const info = address(body, this.options, received, frame.headers.req_id);
    if (!info || !buttonId || !taskId || buttonId === placeholderKey) return;
    const { id, account, conversation, sender, at } = info;
    const found = this.store.get<Card>("card", taskId);
    const card = found?.conversation === conversation ? found : undefined;
    const click: Click = {
      id, taskId, reqId: frame.headers.req_id, user: sender.id, conversation,
      label: card?.buttons.find(button => button.id === buttonId)?.label ?? buttonId, received, used: false,
    };
    const added = this.store.transaction(() => {
      const identity = JSON.stringify([conversation, taskId, sender.id]);
      if (this.store.get("clicked", identity)) return false;
      const inserted = this.inbox.action({ id, channel: "wecom", account, conversation, senderId: sender.id, at,
        messageId: taskId, buttonId, key: card?.key }, received);
      if (inserted) {
        this.store.set("clicked", identity, true);
        this.store.set("latest-click", taskId, click.id);
        this.store.set("click-window", click.id, click);
      }
      return inserted;
    });
    if (added) {
      this.schedule(click);
      this.inbox.wake("action", conversation);
    }
  }

  schedule(click: Click) {
    clearTimeout(this.timers.get(click.id));
    const wait = Math.max(0, Math.min(4_950, this.options.timings.cardAutoUpdateMs) + click.received - Date.now());
    this.timers.set(click.id, setTimeout(() => {
      this.timers.delete(click.id);
      if (!this.running) return;
      void this.update(click, undefined).catch(() => this.options.log("warn", "企业微信卡片未能自动更新。"));
    }, wait));
  }

  async edit(conversation: string, id: string, m: OutboundMessage): Promise<SendResult> {
    const latest = this.store.get<string>("latest-click", id);
    const click = latest && this.store.get<Click>("click-window", latest);
    if (!click || conversation !== click.conversation) return failure("unsupported", "这张卡片当前无法编辑。");
    return this.update(click, m);
  }

  async update(click: Click, m: OutboundMessage | undefined): Promise<SendResult> {
    const { id, taskId, conversation, reqId, received } = click;
    const mayUpdate = () => this.running && received + 5_000 > Date.now() &&
      this.store.get<Click>("click-window", id)?.used === false &&
      (!m || this.store.get<string>("latest-click", taskId) === id);
    if (!mayUpdate()) {
      return failure("unsupported", "这张卡片的更新窗口已经关闭。");
    }
    if (!this.delivery.wire.current?.ready) return publicResult(
      this.delivery.reject(this.delivery.wire.unavailable(), conversation) as Extract<SendResult, { ok: false }>);
    const card = this.store.get<Card>("card", taskId);
    const title = m?.presentation?.title ?? card?.title ?? "请选择";
    const { subtitle, overflow } = m ? cardCopy(m) : { subtitle: card?.subtitle ?? "", overflow: false };
    const buttons = m?.buttons ?? [];
    const template_card = templateCard(taskId, title, subtitle, buttons, m ? "已处理" : `已选：${click.label}`);

    try {
      await this.delivery.wire.send(command.update, {
        response_type: "update_template_card", template_card,
        ...(conversation.startsWith("group:") && { userids: [click.user] }),
      }, reqId, mayUpdate, () => {
        // The sink can call edit while its own action is still pending.
        this.store.set("click-window", id, { ...click, used: true });
        clearTimeout(this.timers.get(id));
        this.timers.delete(id);
      });
      if (this.running && card && m && !conversation.startsWith("group:")) {
        this.store.set("card", taskId, { ...card, title, subtitle, buttons });
      }
    } catch (error) {
      if (!this.running) return failure("network", "企业微信通道正在停止。");
      return publicResult(this.delivery.reject(error, conversation) as Extract<SendResult, { ok: false }>);
    }
    if (m && overflow) {
      const full = await this.sendText({ key: JSON.stringify(["card-edit-copy", click.id]), conversation,
        text: m.text, presentation: { kind: "notice" } });
      return full.ok ? { ok: true, messageIds: [taskId, ...full.messageIds] } : full;
    }
    return { ok: true, messageIds: [taskId] };
  }

  stop() {
    this.running = false;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

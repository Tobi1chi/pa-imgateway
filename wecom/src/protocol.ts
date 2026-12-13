import type { WsFrame } from "@wecom/aibot-node-sdk";

export const command = {
  reply: "aibot_respond_msg",
  send: "aibot_send_msg",
  welcome: "aibot_respond_welcome_msg",
  update: "aibot_respond_update_msg",
} as const;

export interface Media {
  url?: string;
  aeskey?: string;
  filename?: string;
  name?: string;
}

export interface Content {
  msgtype?: string;
  text?: { content?: string };
  voice?: { content?: string };
  image?: Media;
  file?: Media;
  video?: Media;
  mixed?: { msg_item?: Content[] };
}

export interface CardClick {
  card_type?: string;
  event_key?: string;
  task_id?: string;
}

export interface Incoming extends Content {
  msgid?: string;
  chattype?: "single" | "group";
  chatid?: string;
  from?: { userid?: string };
  create_time?: number;
  quote?: Content;
  compat_info?: unknown;
  event?: CardClick & { eventtype?: string; template_card_event?: CardClick };
}

export type IncomingFrame = WsFrame<Incoming>;

export function destination(conversation: string) {
  const colon = conversation.indexOf(":");
  const kind = conversation.slice(0, colon);
  const chatid = conversation.slice(colon + 1);
  if (colon > 0 && chatid && (kind === "single" || kind === "group")) {
    return { chatid, chat_type: kind === "single" ? 1 : 2 };
  }
}

export function markdown(content: string) {
  return { msgtype: "markdown", markdown: { content } };
}

export function streamBody(id: string, finish: boolean, content: string) {
  return { msgtype: "stream", stream: { id, finish, content } };
}

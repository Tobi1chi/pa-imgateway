import type { FeishuConfig, OutboundMessage, RenderedMessage } from "./types.ts";

const TEXT_BYTES = 140_000;
const CARD_BYTES = 27_000;
const SHORT_TEXT = 1_200;
export const MAX_TEXT_LENGTH = 6_000;

const fence = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/;
const markdownSyntax = /(^\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>|~~~)|```|\*\*|__|~~|`[^\n]+`|(?:\*|_)[^\s\n]+(?:\*|_)|!?\[[^\]]*\]\([^)]+\)|^\s*\|.*\|\s*$)/m;

export function escapeMention(text: string): string {
  return text.replace(/<(?=\/?at(?:[\s=_>]|$)|(?:mention|lark-at)(?:[\s=_>]|$))/gi, "&lt;");
}

const bytes = (message: RenderedMessage): number => Buffer.byteLength(JSON.stringify(message));
export const textMessage = (text: string): RenderedMessage => ({
  msg_type: "text",
  content: JSON.stringify({ text: escapeMention(text) }),
});
export function postUpdate(text: string): RenderedMessage[] {
  const rendered: RenderedMessage = {
    msg_type: "post",
    content: JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: escapeMention(text) }]] } }),
  };
  return text.length <= MAX_TEXT_LENGTH && bytes(rendered) <= CARD_BYTES ? [rendered] : [];
}

export function fallbackText(rendered: RenderedMessage): RenderedMessage {
  if (rendered.msg_type === "text") return rendered;
  const card = JSON.parse(rendered.content) as ReturnType<typeof cardBody>;
  const title = card.header?.title.content;
  const extract = (element: CardElement): string[] => {
    if (element.tag === "markdown") return [element.content ?? ""];
    if (element.tag === "div") return [element.text?.content ?? ""];
    return element.elements?.flatMap(extract) ?? [];
  };
  return textMessage([title, ...card.body.elements.flatMap(extract)].filter(Boolean).join("\n\n"));
}

// Markdown and card structure adapted from @larksuite/channel 0.7.1 (MIT), see NOTICE.
function cardMarkdown(text: string): string {
  let tables = 0;
  return blocks(text.replace(/\r\n?/g, "\n")).map(block => {
    if (fence.test(block.split("\n", 1)[0])) return escapeMention(block);
    const lines = block.split("\n");
    for (let index = 0; index < lines.length; index++) {
      if (!lines[index].includes("|") || !/^\s*\|?\s*:?-{3,}/.test(lines[index + 1] ?? "")) continue;
      let end = index + 2;
      while (lines[end]?.includes("|")) end++;
      if (++tables > 5) {
        const table = lines.splice(index, end - index);
        const ticks = "`".repeat(Math.max(3, ...Array.from(table.join("\n").matchAll(/`+/g), match => match[0].length + 1)));
        lines.splice(index, 0, [ticks, ...table, ticks].join("\n"));
      } else {
        index = end - 1;
      }
    }
    return escapeMention(lines.join("\n"))
      .replace(/^ {0,3}#{1,6}\s+(.+?)[ \t]*#*[ \t]*$/gm, "**$1**")
      .replace(/^([^\n]+)\n(?:={3,}|-{3,})\s*$/gm, "**$1**")
      .replace(/!\[([^\]]*)\]\((?:[^()]+|\([^()]*\))*\)/g, (_match, alt: string) => `[图片${alt ? `：${alt}` : ""}]`)
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<\/?[a-z][^<>\r\n]*>/gi, tag => tag.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
  }).join("\n\n");
}

function blocks(text: string): string[] {
  const output: string[] = [];
  let lines: string[] = [];
  let marker: string | undefined;
  const flush = () => {
    if (lines.length) output.push(lines.join("\n"));
    lines = [];
  };
  for (const line of text.split("\n")) {
    const match = fence.exec(line);
    if (marker) {
      lines.push(line);
      if (match && match[1][0] === marker[0] && match[1].length >= marker.length && !match[2].trim()) {
        marker = undefined;
        flush();
      }
    } else if (match) {
      flush();
      marker = match[1];
      lines.push(line);
    } else if (!line.trim()) {
      flush();
    } else {
      lines.push(line);
    }
  }
  flush();
  return output;
}

interface CardElement {
  tag: string;
  content?: string;
  text?: { tag: string; content: string; text_size?: string; text_color?: string };
  elements?: CardElement[];
  [key: string]: unknown;
}

function approvalContent(text: string): CardElement[] {
  const paragraphs = text.split("\n\n");
  const last = paragraphs.at(-1) ?? "";
  const footer = /^\d+\s*(?:秒(?:钟)?|分钟|小时)[^\n]*(?:没回|未回|不回复)[^\n]*$/.test(last) ? paragraphs.pop() : undefined;
  const body = paragraphs.join("\n\n");
  const elements: CardElement[] = body ? [{ tag: "markdown", content: body }] : [];
  if (footer) elements.push({ tag: "div", text: { tag: "plain_text", content: footer, text_size: "notation", text_color: "grey" } });
  return elements;
}

function compactApproval(text: string, title?: string): CardElement[] {
  const firstLine = title || text.split("\n", 1)[0];
  const letters = Array.from(firstLine);
  const clipped = letters.length > 28;
  const summary = clipped ? letters.slice(0, 27).join("") + "…" : firstLine;
  const detail = title
    ? [clipped && title, text].filter(Boolean).join("\n\n")
    : clipped ? text : text.slice(firstLine.length).trimStart();
  const elements: CardElement[] = summary ? [{ tag: "div", text: { tag: "plain_text", content: escapeMention(summary) } }] : [];
  if (detail) elements.push({
    tag: "collapsible_panel",
    expanded: false,
    header: {
      title: { tag: "plain_text", content: "查看详情" },
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    elements: approvalContent(detail),
  });
  return elements;
}

function cardBody(text: string, m: OutboundMessage, config: FeishuConfig, last: boolean, first: boolean) {
  const presentation = m.presentation;
  const approval = presentation?.kind === "approval";
  const compact = config.card?.style === "compact";
  const compactLayout = approval && compact;
  const title = first && presentation?.kind !== "reply"
    ? presentation?.title?.trim() || (approval && !compactLayout && m.buttons?.length ? "待审批" : undefined)
    : undefined;
  const elements: CardElement[] = compactLayout ? compactApproval(text, title)
    : approval ? approvalContent(text) : text ? [{ tag: "markdown", content: text }] : [];
  if (last && m.buttons?.length) {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns: m.buttons.map(button => ({
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [{
          tag: "button",
          text: { tag: "plain_text", content: escapeMention(button.label) },
          type: button.style ?? "default",
          size: "large",
          width: "fill",
          behaviors: [{ type: "callback", value: { pa: 1, b: button.id } }],
        }],
      })),
    });
  }
  if (!elements.length) elements.push({ tag: "markdown", content: " " });
  const palette = { neutral: "grey", info: "blue", success: "green", warning: "orange", danger: "red" } as const;
  return {
    schema: "2.0",
    config: { update_multi: true },
    ...(title && !compactLayout && {
      header: {
        title: { tag: "plain_text", content: escapeMention(title) },
        template: palette[presentation?.tone ?? (presentation?.kind === "approval" ? "warning" : "neutral")],
        ...(compact && { padding: "6px 12px 6px 12px" }),
      },
    }),
    body: { padding: compact ? "6px 12px 6px 12px" : "12px 12px 12px 12px", elements },
  };
}

function splitText(text: string, fits: (text: string) => boolean): string[] {
  const chunks: string[] = [];
  let current = "";
  for (let block of blocks(text)) {
    const combined = current ? `${current}\n\n${block}` : block;
    if (fits(combined)) {
      current = combined;
      continue;
    }
    if (current) chunks.push(current);
    current = "";
    const opening = fence.exec(block.split("\n", 1)[0]);
    if (opening) {
      const lines = block.split("\n");
      const end = fence.exec(lines.at(-1) ?? "");
      const closed = lines.length > 1 && end && end[1][0] === opening[1][0] &&
        end[1].length >= opening[1].length && !end[2].trim();
      block = lines.slice(1, closed ? -1 : undefined).join("\n");
    }
    const wrap = (part: string) => opening ? `${opening[0]}\n${part}\n${opening[1]}` : part;
    const characters = Array.from(block);
    let offset = 0;
    while (offset < characters.length && (characters.length - offset > MAX_TEXT_LENGTH ||
      !fits(wrap(characters.slice(offset).join(""))))) {
      let low = 0;
      let high = Math.min(MAX_TEXT_LENGTH + 1, characters.length - offset);
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (fits(wrap(characters.slice(offset, offset + mid).join("")))) low = mid;
        else high = mid;
      }
      if (!low) throw new RangeError("飞书消息的标题、按钮或代码围栏太长，无法放入一条卡片。");
      const newline = characters.lastIndexOf("\n", offset + low - 1);
      const end = newline > offset + low / 2 ? newline + 1 : offset + low;
      chunks.push(wrap(characters.slice(offset, end).join("")));
      offset = end;
    }
    if (offset < characters.length || opening) current = wrap(characters.slice(offset).join(""));
  }
  if (current) chunks.push(current);
  return chunks;
}

function splitPlain(text: string): RenderedMessage[] {
  const parts: RenderedMessage[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + MAX_TEXT_LENGTH, text.length);
    if (end < text.length) {
      const paragraph = text.lastIndexOf("\n\n", end - 2);
      const line = text.lastIndexOf("\n", end - 1);
      if (paragraph > start + MAX_TEXT_LENGTH / 2) end = paragraph + 2;
      else if (line > start + MAX_TEXT_LENGTH / 2) end = line + 1;
      else if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
    }
    let part = textMessage(text.slice(start, end));
    while (bytes(part) > TEXT_BYTES) {
      end = start + Math.floor((end - start) / 2);
      if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
      part = textMessage(text.slice(start, end));
    }
    parts.push(part);
    start = end;
  }
  return parts;
}

export function renderOutbound(m: OutboundMessage, config: FeishuConfig): RenderedMessage[] {
  const text = m.text || "";
  const hasButtons = !!m.buttons?.length;
  if (!text.trim() && !hasButtons && !m.presentation && !m.partial) return [];

  const kind = m.presentation?.kind;
  const card = m.partial || hasButtons || (config.render !== "text" &&
    (config.render === "card" || kind === "approval" || kind === "notice" ||
      (kind !== "reply" && text.length > SHORT_TEXT) || markdownSyntax.test(text)));
  if (!card) return splitPlain(escapeMention(text.trim() ? text : " "));

  const make = (body: string, last: boolean, first: boolean): RenderedMessage => ({
    msg_type: "interactive",
    content: JSON.stringify(cardBody(body, m, config, last, first)),
  });
  let body = text;
  if ((kind === "approval" || kind === "notice") && m.presentation?.title?.trim()) {
    const [heading, ...rest] = text.trimStart().split(/\r?\n[ \t]*\r?\n/);
    if (heading.trim() === m.presentation.title.trim()) body = rest.join("\n\n");
  }
  const markdown = cardMarkdown(body);
  if (bytes(make("", true, true)) > CARD_BYTES) {
    throw new RangeError("飞书卡片的标题或按钮超出大小限制。");
  }
  const fits = (chunk: string, last: boolean, first: boolean) =>
    chunk.length <= MAX_TEXT_LENGTH && bytes(make(chunk, last, first)) <= CARD_BYTES;
  if (fits(markdown, true, true)) return [make(markdown, true, true)];
  const pieces = splitText(markdown, chunk => fits(chunk, false, true));
  if (bytes(make(pieces.at(-1) ?? "", true, pieces.length <= 1)) > CARD_BYTES) pieces.push("");
  return pieces.map((part, index) => make(part, index === pieces.length - 1, index === 0));
}

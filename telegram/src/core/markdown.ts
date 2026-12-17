import { fail as invariantFailure } from "node:assert/strict";
import { Lexer, marked, type MarkedToken, type Token, type Tokens } from "marked";
import type { InputRichBlock, MessageEntity, RichText } from "@grammyjs/types";

type Mark = "bold" | "italic" | "strikethrough" | "code";
type Inline = string | { mark: Mark; content: Inline[] } | { url: string; content: Inline[] };
type Align = "left" | "center" | "right";
type Block =
  | { type: "paragraph"; content: Inline[] }
  | { type: "heading"; content: Inline[]; level: 1 | 2 | 3 | 4 | 5 | 6 }
  | { type: "divider" }
  | { type: "pre"; text: string; language?: string }
  | { type: "quote"; blocks: Block[] }
  | { type: "list"; items: Array<{ blocks: Block[]; ordinal?: number; checked?: boolean }> }
  | { type: "table"; rows: Inline[][][]; align: Align[] };

export interface ClassicText {
  text: string;
  entities: MessageEntity[];
}

function allowedLink(url: string): boolean {
  if (!/^(https?:\/\/|tg:\/\/|mailto:)/i.test(url)) return false;
  try {
    return Boolean(new URL(url).pathname || new URL(url).hostname);
  } catch {
    return false;
  }
}

function inline(tokens: Token[]): Inline[] {
  return tokens.flatMap((entry): Inline[] => {
    const token = entry as MarkedToken;
    switch (token.type) {
      case "strong":
      case "em":
      case "del":
        return [{
          mark: token.type === "strong" ? "bold" : token.type === "em" ? "italic" : "strikethrough",
          content: inline(token.tokens),
        }];
      case "codespan": return [{ mark: "code", content: [token.text] }];
      case "link":
      case "image": {
        const url = /^www\./i.test(token.href) ? `https://${token.href}` : token.href;
        const content = token.tokens?.length ? inline(token.tokens) : [token.text || token.href];
        return allowedLink(url) ? [{ url, content }] : [...content, ` (${token.href})`];
      }
      case "br": return ["\n"];
      case "checkbox": return [];
      case "text": return token.tokens ? inline(token.tokens) : [token.text];
      case "escape": return [token.text];
      default: return [token.raw];
    }
  });
}

function table(token: Tokens.Table): Block {
  const rows = [token.header, ...token.rows].map(row => row.map(cell => inline(cell.tokens)));
  // GFM truncates cells beyond the header width. Keep their contents for chat.
  token.raw.trimEnd().split("\n").slice(2).forEach((line, index) => {
    const cells = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/);
    for (const extra of cells.slice(token.align.length)) {
      rows[index + 1]?.push(inline(Lexer.lexInline(extra.trim())));
    }
  });
  const columns = Math.max(token.align.length, ...rows.map(row => row.length));
  const align = Array.from({ length: columns }, (_, i) => token.align[i] ?? "left");
  return { type: "table", rows, align };
}

function blocks(tokens: Token[]): Block[] {
  const result: Block[] = [];
  for (const entry of tokens) {
    const token = entry as MarkedToken;
    switch (token.type) {
      case "space": break;
      case "heading":
        result.push(token.text
          ? { type: "heading", level: token.depth as 1 | 2 | 3 | 4 | 5 | 6, content: inline(token.tokens) }
          : { type: "paragraph", content: [token.raw.trimEnd()] });
        break;
      case "hr":
        result.push({ type: "divider" });
        break;
      case "code": {
        const opening = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw)?.[1];
        const end = token.raw.trimEnd().split("\n").at(-1) ?? "";
        const closed = opening && token.raw.trimEnd().includes("\n")
          && new RegExp(`^ {0,3}${opening[0]}{${opening.length},}$`).test(end.trimEnd());
        const text = opening && !closed ? token.raw.trimEnd() : token.text;
        const language = token.lang?.trim().split(/\s+/)[0];
        result.push({ type: "pre", text: text || token.raw.trimEnd(), language });
        break;
      }
      case "blockquote":
        result.push({ type: "quote", blocks: blocks(token.tokens) });
        break;
      case "list":
        result.push({ type: "list", items: token.items.map((item, index) => ({
          blocks: blocks(item.tokens),
          ordinal: token.ordered ? Number(token.start) + index : undefined,
          checked: item.task ? Boolean(item.checked) : undefined,
        })) });
        break;
      case "table":
        result.push(table(token));
        break;
      case "text":
      case "paragraph":
        result.push({ type: "paragraph", content: token.tokens ? inline(token.tokens) : [token.text] });
        break;
      case "checkbox":
        break;
      default:
        result.push({ type: "paragraph", content: [token.raw.trimEnd()] });
    }
  }
  return result;
}

function plainInline(content: Inline[]): string {
  return content.map(part => typeof part === "string" ? part : plainInline(part.content)).join("");
}

class Classic {
  text = "";
  entities: MessageEntity[] = [];

  append(text: string) {
    this.text += text;
  }

  mark(type: Mark | "pre" | "blockquote" | "text_link", emit: () => void, value?: string) {
    const offset = this.text.length;
    const before = this.entities.length;
    emit();
    const end = this.text.length;
    if (end === offset) return;
    const added = this.entities.slice(before);
    if (type === "pre" || type === "code") {
      this.entities.length = before;
      this.entities.push(type === "pre"
        ? { type, offset, length: end - offset, ...(value ? { language: value } : {}) }
        : { type, offset, length: end - offset });
      return;
    }
    let start = offset;
    for (const entity of added.filter(entity => entity.type === "pre" || entity.type === "code" ||
      (entity.type === type && (type === "blockquote" || type === "text_link"))).sort((a, b) => a.offset - b.offset)) {
      this.span(type, start, entity.offset, value);
      start = Math.max(start, entity.offset + entity.length);
    }
    this.span(type, start, end, value);
  }

  private span(type: Mark | "blockquote" | "text_link", offset: number, end: number, value?: string) {
    if (end <= offset || !this.text.slice(offset, end).trim()) return;
    this.entities.push(type === "text_link"
      ? { type, offset, length: end - offset, url: (value ?? invariantFailure("Expected value")) }
      : { type, offset, length: end - offset });
  }

  inline(content: Inline[]) {
    for (const part of content) {
      if (typeof part === "string") this.append(part);
      else if ("mark" in part) this.mark(part.mark, () => this.inline(part.content));
      else this.mark("text_link", () => this.inline(part.content), part.url);
    }
  }
}

function width(text: string): number {
  let result = 0;
  for (const char of text) {
    const cp = char.codePointAt(0) ?? invariantFailure("Expected char.codePointAt");
    if (/\p{Mark}|\p{Default_Ignorable_Code_Point}/u.test(char)) continue;
    const wide = cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a
      || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19)
      || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff01 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6) || cp >= 0x20000);
    result += wide || /\p{Emoji_Presentation}/u.test(char) ? 2 : 1;
  }
  return result;
}

function classicTable(rows: Inline[][][], align: Align[]): string {
  const data = rows.map(row => align.map((_, i) => plainInline(row[i] ?? []).replace(/\n/g, " ")));
  const columns = align.map((_, i) => Math.max(1, ...data.map(row => width(row[i]))));
  const lines = data.map(row => row.map((cell, i) => {
    const pad = columns[i] - width(cell);
    const left = align[i] === "right" ? pad : align[i] === "center" ? Math.floor(pad / 2) : 0;
    return " ".repeat(left) + cell + " ".repeat(pad - left);
  }).join(" │ "));
  lines.splice(1, 0, columns.map(size => "─".repeat(size)).join("─┼─"));
  return lines.join("\n");
}

function renderClassic(document: Block[], output: Classic, depth = 0, separation = "\n\n") {
  document.forEach((block, index) => {
    if (index) output.append(separation);
    switch (block.type) {
      case "paragraph": output.inline(block.content); break;
      case "heading": output.mark("bold", () => output.inline(block.content)); break;
      case "divider": output.append("────────"); break;
      case "pre": output.mark("pre", () => output.append(block.text), block.language); break;
      case "quote": output.mark("blockquote", () => renderClassic(block.blocks, output, depth)); break;
      case "list":
        block.items.forEach((item, position) => {
          if (position) output.append("\n");
          output.append("  ".repeat(depth));
          if (item.ordinal !== undefined) output.append(`${item.ordinal}. `);
          else if (item.checked === undefined) output.append("• ");
          if (item.checked !== undefined) output.append(item.checked ? "☑ " : "☐ ");
          renderClassic(item.blocks, output, depth + 1, "\n");
        });
        break;
      case "table": output.mark("pre", () => output.append(classicTable(block.rows, block.align))); break;
    }
  });
}

function renderRich(document: Block[]): { blocks: InputRichBlock<never>[]; interesting: boolean } | undefined {
  let interesting = false;
  let limitExceeded = false;
  let characters = 0;
  let count = 0;
  const measure = (text: string) => {
    characters += Array.from(text).length;
    return text;
  };

  function richInline(content: Inline[], depth: number): RichText {
    if (depth > 16) limitExceeded = true;
    if (content.length === 1 && typeof content[0] === "string") return measure(content[0]);
    return content.map(part => {
      if (typeof part === "string") return measure(part);
      const text = richInline(part.content, depth + 1);
      return "mark" in part ? { type: part.mark, text } : { type: "url", url: part.url, text };
    });
  }

  function richBlocks(source: Block[], depth: number): InputRichBlock<never>[] {
    if (depth > 16) limitExceeded = true;
    return source.map((block): InputRichBlock<never> => {
      count++;
      switch (block.type) {
        case "paragraph": return { type: "paragraph", text: richInline(block.content, depth) };
        case "heading":
          interesting = true;
          return { type: "heading", size: block.level, text: richInline(block.content, depth) };
        case "divider": return { type: "divider" };
        case "pre": return { type: "pre", text: measure(block.text), language: block.language };
        case "quote": return { type: "blockquote", blocks: richBlocks(block.blocks, depth + 1) };
        case "list":
          return { type: "list", items: block.items.map(item => {
            count++;
            if (item.checked !== undefined) interesting = true;
            const content: Block[] = item.blocks.length ? item.blocks : [{ type: "paragraph", content: [] }];
            return { blocks: richBlocks(content, depth + 2),
              ...(item.ordinal === undefined ? {} : { type: "1", value: item.ordinal }),
              ...(item.checked === undefined ? {} : { has_checkbox: true, ...(item.checked ? { is_checked: true } : {}) }),
            };
          }) };
        case "table":
          interesting = true;
          count += block.rows.length;
          if (block.align.length > 20) limitExceeded = true;
          return { type: "table", is_bordered: true, cells: block.rows.map((row, index) =>
            block.align.map((align, i) => ({ text: richInline(row[i] ?? [], depth + 1), align, valign: "top",
              ...(index === 0 ? { is_header: true } : {}),
            }))) };
      }
      throw new Error("Unknown rich block");
    });
  }

  const rendered = richBlocks(document, 1);
  return !limitExceeded && characters <= 32_768 && count <= 500 && rendered.length
    ? { blocks: rendered, interesting } : undefined;
}

export function renderMarkdown(source: string, withRich = true) {
  try {
    const document = blocks(marked.lexer(source));
    const classic = new Classic();
    renderClassic(document, classic);
    classic.entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
    const plain = !classic.text.trim() && source.trim()
      ? { text: source, entities: [] }
      : { text: classic.text, entities: classic.entities };
    return {
      classic: plain,
      rich: withRich ? renderRich(document) : undefined,
    };
  } catch {
    return { classic: { text: source, entities: [] }, rich: undefined };
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function splitAt(text: string, start: number, limit: number) {
  const upper = start + limit;
  // Use only boundaries inside a fixed window so appending text keeps completed cuts stable.
  const low = start + Math.floor(limit / 2);
  const search = text.slice(low, upper);
  const paragraph = search.lastIndexOf("\n\n");
  if (paragraph >= 0) return low + paragraph + 2;
  const line = search.lastIndexOf("\n");
  if (line >= 0) return low + line + 1;
  const spaces = [...search.matchAll(/[ \t]+/g)];
  const space = spaces.at(-1);
  if (space) return low + space.index + space[0].length;

  const containing = graphemes.segment(text.slice(start, upper + 32)).containing(limit);
  const cut = containing ? start + containing.index : upper;
  if (cut > start) return cut;
  const last = text.charCodeAt(upper - 1);
  return last >= 0xd800 && last <= 0xdbff ? upper - 1 : upper;
}

export function splitClassic(source: ClassicText, limit = 4096, firstLimit = limit): ClassicText[] {
  const result: ClassicText[] = [];
  for (let start = 0; start < source.text.length;) {
    const size = result.length ? limit : firstLimit;
    let end = source.text.length - start <= size ? source.text.length : splitAt(source.text, start, size);
    if (size > 1 && end - start === size && !source.text.slice(start, end).trim()) end--;
    const text = source.text.slice(start, end);
    const entities = source.entities.flatMap(entity => {
      const left = Math.max(start, entity.offset);
      const right = Math.min(end, entity.offset + entity.length);
      return right > left ? [{ ...entity, offset: left - start, length: right - left }] : [];
    });
    result.push({ text, entities });
    start = end;
  }
  return result;
}

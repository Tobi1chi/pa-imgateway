import { fail as invariantFailure } from "node:assert/strict";
export const maxBytes = 20_480;
export const maxTextLength = 6_820;

function fits(text: string) {
  return text.length <= maxTextLength && Buffer.byteLength(text) <= maxBytes;
}

function textEnd(value: string, start: number, bytes: number, length = maxTextLength) {
  let end = start;
  let size = 0;
  while (end < value.length) {
    const cp = value.codePointAt(end) ?? invariantFailure("Expected value.codePointAt");
    size += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    const units = cp < 0x10000 ? 1 : 2;
    if (size > bytes || end - start + units > length) break;
    end += units;
  }
  return end;
}

export function partialText(value: string, suffix = "") {
  if (fits(value + suffix)) return value + suffix;
  const tail = "…" + suffix;
  return value.slice(0, textEnd(value, 0, maxBytes - Buffer.byteLength(tail), maxTextLength - tail.length)) + tail;
}

export function clip(value: string, count: number) {
  const chars = Array.from(value);
  return chars.length <= count ? value : chars.slice(0, count - 1).join("") + "…";
}

type Fence = { mark: string; open: string };
type Transition = { start: number; end: number; fence?: Fence };

function fences(text: string) {
  const result: Transition[] = [];
  let fence: Fence | undefined;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const [line, mark, suffix] = match;
    if (fence) {
      if (mark[0] !== fence.mark[0] || mark.length < fence.mark.length || suffix.trim()) continue;
      fence = undefined;
    } else {
      if (mark[0] === "`" && suffix.includes("`")) continue;
      // Bound the artificial reopen marker so a malformed info string cannot exhaust a message.
      fence = { mark: mark.length <= 256 ? mark : mark[0].repeat(3), open: "" };
      fence.open = fence.mark + suffix.slice(0, textEnd(suffix, 0, 256)) + "\n";
    }
    result.push({ start: match.index, end: match.index + line.length, fence });
  }
  return result;
}

export function splitMarkdown(text: string): string[] {
  if (!text) return [];
  if (fits(text)) return [text];
  const marks = fences(text);
  const result: string[] = [];
  let start = 0;
  let active: Fence | undefined;
  let markIndex = 0;

  while (start < text.length) {
    const prepend = active?.open ?? "";
    const endWithin = (reserve: number) => textEnd(text, start,
      maxBytes - Buffer.byteLength(prepend) - reserve, maxTextLength - prepend.length - reserve);
    let end = endWithin(0);
    if (end === text.length) {
      result.push(prepend + text.slice(start));
      break;
    }

    // Reserve room for a closing marker only when the boundary falls inside a fence.
    const stateAt = (boundary: number) => {
      let index = markIndex;
      let fence = active;
      while (marks[index] && marks[index].end <= boundary) fence = marks[index++].fence;
      return { index, fence };
    };
    let fence = stateAt(end).fence;
    if (fence) end = endWithin(Buffer.byteLength(fence.mark) + 1);
    const candidate = text.slice(start, end);
    const pick = (pattern: RegExp) => {
      let boundary = 0;
      for (const match of candidate.matchAll(pattern)) boundary = match.index + match[0].length;
      return boundary >= maxTextLength / 2 || Buffer.byteLength(candidate.slice(0, boundary)) >= maxBytes / 2 ? boundary : 0;
    };
    end = start + (pick(/\r?\n[ \t]*\r?\n/g) || pick(/\r?\n/g) || pick(/[。！？；]|[.!?](?:[ \t]+|$)/g)
      || candidate.length);

    const transition = marks[stateAt(end).index];
    if (transition && transition.start > start && transition.start < end) end = transition.start;
    fence = stateAt(end).fence;
    if (fence && !fits(prepend + text.slice(start, end) + "\n" + fence.mark)) {
      end = endWithin(Buffer.byteLength(fence.mark) + 1);
      fence = stateAt(end).fence;
    }
    const chunk = prepend + text.slice(start, end);
    result.push(fence ? chunk + (chunk.endsWith("\n") ? "" : "\n") + fence.mark : chunk);
    ({ index: markIndex, fence: active } = stateAt(end));
    start = end;
  }
  return result;
}

export function stripMention(text: string, name?: string) {
  const escaped = name?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mention = escaped ? new RegExp(`^\\s*[@＠]${escaped}(?=$|[\\s:：,，])(?:[：:,，])?\\s*`)
    : /^\s*[@＠][^\s:：,，]+(?:[：:,，])?\s*/;
  return text.replace(mention, "");
}

export function cardSubtitle(text: string) {
  return Array.from(text).length <= 112 &&
    !/[\r\n`*_~[\]<>]|^\s*(?:#{1,6}(?:\s|$)|[+-]\s|\d+[.)]\s|[-=]{3,}\s*$)|https?:\/\//i.test(text);
}

import { fail as invariantFailure } from "node:assert/strict";
const fenceStart = /^ {0,3}(`{3,}|~{3,})([^\n]*)/;
const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

type Block = { text: string; fence?: string; opening?: string; body?: string; closing?: string };

function blocks(text: string): Block[] {
  const result: Block[] = [];
  let plain = "";
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  for (let i = 0; i < lines.length; i++) {
    const opening = lines[i];
    const match = fenceStart.exec(opening);
    if (!match) {
      plain += opening;
      continue;
    }
    if (plain) result.push({ text: plain });
    plain = "";
    const fence = match[1];
    const endFence = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*\\n?$`);
    let body = "";
    while (i + 1 < lines.length && !endFence.test(lines[i + 1])) body += lines[++i];
    if (body && !body.endsWith("\n")) body += "\n";
    const closing = i + 1 < lines.length ? lines[++i] : fence;
    const opener = opening.endsWith("\n") ? opening : opening + "\n";
    result.push({ text: opener + body + closing, fence, opening: opener, body, closing });
  }
  if (plain) result.push({ text: plain });
  return result;
}

export function filterMarkdown(text: string): string {
  return blocks(text.replace(/\r\n?/g, "\n")).map((block) => {
    if (block.fence) return block.text;
    return block.text.replace(/^ {0,3}#{5,6}[ \t]+/gm, "")
      .replace(/(`+)([^`\n]+)\1|!?\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)|(?<![*_])(\*{3}|_{3}|\*|_)(?![*_\s])([^\n]+?)(?<!\s)\5(?![*_])/g,
        (whole, code: string | undefined, _inside: string, label: string | undefined, url: string | undefined,
          marker: string | undefined, italic: string | undefined) => {
          if (code) return whole;
          if (url !== undefined) return label && label !== url ? `${label}（${url}）` : url;
          if (italic && hasCjk.test(italic)) return marker?.length === 3 ? `**${italic}**` : italic;
          return whole;
        });
  }).join("");
}

export function length(text: string): number {
  return [...text].length;
}

export function splitMarkdown(text: string, limit: number): string[] {
  const parts: string[] = [];
  let current = "";
  let used = 0;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const units = (value: string) => Array.from(segmenter.segment(value)).flatMap(({ segment }) => {
    const size = length(segment);
    return size <= limit ? [{ segment, size }] : [...segment].map((char) => ({ segment: char, size: 1 }));
  });
  type Unit = ReturnType<typeof units>[number];

  function append(value: string): void {
    current += value;
    used += length(value);
  }

  function flush(): void {
    if (current) parts.push(current);
    current = "";
    used = 0;
  }

  function fit(input: Unit[], offset: number, room: number) {
    let end = offset;
    let line = offset;
    while (end < input.length && input[end].size <= room) {
      room -= input[end].size;
      if (input[end++].segment.endsWith("\n")) line = end;
    }
    return { end, line };
  }

  const slice = (input: Unit[], start: number, end: number) =>
    input.slice(start, end).map(({ segment }) => segment).join("");

  function appendPlain(value: string): void {
    const input = units(value);
    for (let offset = 0; offset < input.length;) {
      const room = limit - used;
      const { end, line } = fit(input, offset, room);
      if (current && (end === offset || end < input.length && line === offset && room < limit / 4)) {
        flush();
        continue;
      }
      let cut = end < input.length && line > offset ? line : end;
      // 硬切后，行内的反引号或波浪号不能变成续条开头的围栏。
      while (cut > offset + 1 && fenceStart.test(slice(input, cut, cut + 6))) cut--;
      append(slice(input, offset, cut));
      offset = cut;
      if (offset < input.length) flush();
    }
  }

  for (const block of blocks(text)) {
    if (!block.fence) {
      appendPlain(block.text);
      continue;
    }
    const size = length(block.text);
    if (size <= limit) {
      if (used + size > limit) flush();
      append(block.text);
      continue;
    }

    const body = block.body ?? invariantFailure("Expected block.body");
    const input = units(body);
    const needs = input.reduce((max, unit) => Math.max(max, unit.size + Number(!unit.segment.endsWith("\n"))), 0);
    let fence = block.fence;
    const safeFence = (minimum: number) => {
      const marker = (char: string, min: number) => {
        let size = min;
        for (const [run] of body.matchAll(new RegExp(char + "+", "g"))) size = Math.max(size, run.length + 1);
        return char.repeat(size);
      };
      const same = marker((block.fence ?? invariantFailure("Expected block.fence"))[0], minimum);
      const alternate = marker((block.fence ?? invariantFailure("Expected block.fence"))[0] === "`" ? "~" : "`", 3);
      return same.length <= alternate.length ? same : alternate;
    };
    // 超长行的行内标记可能在续条中变成独立一行。
    if (body.includes(fence)) fence = safeFence(fence.length);
    let opening = (block.opening ?? invariantFailure("Expected block.opening")).replace(block.fence, fence);
    if (length(opening) + fence.length + needs > limit) opening = fence + "\n";
    if (length(opening) + fence.length + needs > limit && fence.length > 3) {
      fence = safeFence(3);
      opening = fence + "\n";
    }
    if (length(opening) + fence.length + needs > limit) {
      appendPlain(body);
      continue;
    }

    const overhead = length(opening) + fence.length;
    const closing = fence === block.fence ? (block.closing ?? invariantFailure("Expected block.closing"))
      : (block.closing ?? invariantFailure("Expected block.closing")).replace(/^([ ]{0,3})(?:`{3,}|~{3,})/, (_, indent) => indent + fence);
    const closingLine = closing.replace(/\n$/, "");
    let remaining = length(body);
    for (let offset = 0; ; ) {
      if (used + length(opening) + remaining + length(closing) <= limit) {
        append(opening + slice(input, offset, input.length) + closing);
        break;
      }
      const room = limit - used - overhead;
      const { line } = fit(input, offset, room);
      if (current && (line === offset || room < 0)) {
        flush();
        continue;
      }
      // 只有完整代码行才填进已有消息。整条仍放不下一行时，留一个换行给闭合围栏。
      const end = line > offset ? line : fit(input, offset, room - 1).end;
      const payload = slice(input, offset, end);
      const fragment = opening + payload + (payload && !payload.endsWith("\n") ? "\n" : "");
      const suffix = end === input.length && used + length(fragment + closingLine) <= limit ? closingLine : fence;
      append(fragment + suffix);
      if (end === input.length) {
        if (closing.endsWith("\n")) appendPlain("\n");
        break;
      }
      remaining -= length(payload);
      offset = end;
      flush();
    }
  }
  flush();
  return parts;
}

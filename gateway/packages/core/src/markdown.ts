function cut(text: string, max: number): number {
  if (text.length <= max) return text.length;
  const head = text.slice(0, max);
  for (const separator of [/\n[ \t]*\n/g, /[。！？.!?](?:[ \t]+|(?<=[。！？]))/gu, /\n/g, /[ \t]+/g]) {
    const boundary = [...head.matchAll(separator)].at(-1);
    if (boundary?.index !== undefined && boundary.index > 0) return boundary.index + boundary[0].length;
  }
  return /[\uD800-\uDBFF]/u.test(head.at(-1) ?? "") && max > 1 ? max - 1 : max;
}

/** Keep complete fences together, reopening the fence when a block itself exceeds the limit. */
export function splitMarkdown(text: string, max: number): string[] {
  if (!Number.isInteger(max) || max < 1) throw new RangeError("max must be a positive integer");
  const parts: string[] = [];
  let tail = "";
  const flush = () => { if (tail) parts.push(tail); tail = ""; };
  const prose = (value: string) => {
    if (!value) return;
    if (tail && tail.length + value.length > max) flush();
    while (value.length > max) {
      const length = cut(value, max);
      parts.push(value.slice(0, length));
      value = value.slice(length);
    }
    tail += value;
  };
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let plain = "";
  for (let i = 0; i < lines.length; i++) {
    const opening = lines[i].match(/^ {0,3}(`{3,}|~{3,})[^\n]*\n$/);
    if (!opening) { plain += lines[i]; continue; }
    prose(plain);
    plain = "";
    const start = lines[i];
    const fence = opening[1];
    const closePattern = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*(?:\\r?\\n)?$`);
    let end = i + 1;
    while (end < lines.length && !closePattern.test(lines[end])) end++;
    const body = lines.slice(i + 1, end).join("");
    const closing = lines[end] ?? "";
    i = end;
    const block = start + body + closing;
    if (block.length <= max) {
      if (tail.length + block.length > max) flush();
      tail += block;
      continue;
    }
    const room = max - start.length - Math.max(closing.length, fence.length) - 1;
    if (room < 2) { prose(block); continue; }
    flush();
    let remaining = body;
    while (remaining.length > room) {
      const length = cut(remaining, room);
      const fragment = remaining.slice(0, length);
      parts.push(start + fragment + (fragment.endsWith("\n") ? "" : "\n") + fence);
      remaining = remaining.slice(length);
    }
    tail = start + remaining + closing;
  }
  prose(plain);
  flush();
  return parts;
}

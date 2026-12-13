const secretField = /key|token|password|secret|cookie|authorization/i;

function shorten(text: string) {
  const chars = [...text];
  return chars.length > 300 ? chars.slice(0, 299).join("") + "…" : text;
}

function markdownValue(value: unknown): string {
  if (typeof value === "string") {
    const text = shorten(value);
    return text.includes("\n") ? "\n" + text.split(/\r?\n/).map(line => "> " + line).join("\n") : " " + text;
  }
  if (value === null || typeof value !== "object") return " " + JSON.stringify(value);
  const json = JSON.stringify(value, (key, item: unknown) =>
    secretField.test(key) ? "•••" : typeof item === "string" ? shorten(item) : item);
  const fence = "`".repeat(Math.max(3, ...[...json.matchAll(/`+/g)].map(match => match[0].length + 1)));
  return "\n" + fence + "json\n" + json + "\n" + fence;
}

export function argumentPreview(raw: string): string {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { return "这次的工具参数没法预览。"; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return "**参数**：" + markdownValue(value);
  return Object.entries(value).map(([key, item]) =>
    "**" + key.replace(/[\r\n]/g, " ").replaceAll("*", "\\*") + "**：" + (secretField.test(key) ? " •••" : markdownValue(item)),
  ).join("\n\n");
}

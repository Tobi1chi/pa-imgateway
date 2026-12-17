// DSH's bundled file tools take file_path, while apply_patch takes patch text in input.
export function approvalFile(tool: string, raw: string): string | undefined {
  if (!["read", "read_image", "write", "edit", "apply_patch"].includes(tool)) return;
  let args: Record<string, unknown> | null;
  try { args = JSON.parse(raw); }
  catch { return; }
  const path = tool === "apply_patch"
    ? typeof args?.input === "string" ? args.input.match(/^\*\*\* (?:Add|Update|Delete) File: ([^\r\n]+)/m)?.[1] : undefined
    : args?.file_path;
  if (typeof path !== "string") return;
  const name = path.trim().split(/[\\/]/).at(-1)?.replace(/[[\p{Cc}&&\p{ASCII}]--\u007f]/gv, " ");
  if (!name) return;
  const chars = [...name];
  return chars.length > 40 ? chars.slice(0, 39).join("") + "…" : name;
}

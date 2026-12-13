import type { ApprovalRequest } from "./types.ts";

type TitleInput = Pick<ApprovalRequest, "title" | "reason" | "toolName" | "fileName">;

function mentionsTool(text: string, name: string): boolean {
  if (!name) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?![a-z0-9_])`, "i").test(text);
}

function fallbackTitle({ toolName, fileName }: TitleInput): string {
  const file = fileName?.trim().replace(/\s+/g, " ");
  const target = file && !mentionsTool(file, toolName) ? `「${file}」` : "文件";
  switch (toolName) {
    case "bash":
    case "pwsh":
    case "shell":
      return "要运行一条命令，可以吗？";
    case "terminal_open":
      return "要打开一个终端，可以吗？";
    case "terminal_send":
      return "要向终端发送输入，可以吗？";
    case "write":
      return `要写入${target}，可以吗？`;
    case "edit":
    case "apply_patch":
      return `要修改${target}，可以吗？`;
    case "read":
    case "read_image":
      return `要读取${target}，可以吗？`;
    case "web_search":
      return "要上网搜索资料，可以吗？";
    case "web_fetch":
      return "要打开网页并读取内容，可以吗？";
    default:
      return "要做一步需要你同意的操作";
  }
}

export function approvalCopy(request: TitleInput): { title: string; reason: string } {
  const reason = request.reason?.trim() ?? "";
  const [rawLine = "", ...rest] = reason.split(/\r?\n/);
  const line = rawLine.trim();
  const explicit = request.title?.trim().replace(/\s+/g, " ");
  const humanTitle = (text: string) => !mentionsTool(text, request.toolName) && !/^使用\s*[a-z0-9_]/i.test(text);
  if (explicit && humanTitle(explicit)) {
    return { title: explicit, reason: line === explicit ? rest.join("\n").trim() : reason };
  }
  if (/\p{Script=Han}/u.test(line) && humanTitle(line)) {
    const characters = [...line];
    return characters.length > 40
      ? { title: characters.slice(0, 40).join("") + "…", reason }
      : { title: line, reason: rest.join("\n").trim() };
  }
  return { title: fallbackTitle(request), reason };
}

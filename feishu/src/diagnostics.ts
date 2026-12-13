import { obj, str } from "./inbound.ts";
import type { ChannelSink, FeishuOptions } from "./types.ts";

const read = ["im:message:readonly", "im:message.history:readonly", "im:message"];
const send = ["im:message:send_as_bot", "im:message:send", "im:message"];
const edit = ["im:message:send_as_bot", "im:message:update", "im:message"];
const reaction = ["im:message.reactions:write_only", "im:message"];
const resource = ["im:resource", "im:resource:upload"];
const operations = {
  download: { name: "下载附件", scopes: read },
  send: { name: "发送消息", scopes: send },
  reply: { name: "回复消息", scopes: send },
  editText: { name: "编辑消息", scopes: edit },
  editCard: { name: "编辑消息", scopes: edit },
  addReaction: { name: "添加表情", scopes: reaction },
  deleteReaction: { name: "删除表情", scopes: reaction },
  image: { name: "上传图片", scopes: resource },
  file: { name: "上传文件", scopes: resource },
  urgent: { name: "应用内加急", scopes: ["im:message.urgent", "im:message.urgent:app_send"] },
  bot: { name: "获取机器人信息" },
  token: { name: "获取令牌" },
  discovery: { name: "长连接发现" },
  handshake: { name: "长连接握手" },
} satisfies Record<string, { name: string; scopes?: string[] }>;

export type Operation = keyof typeof operations;
export type State = Parameters<ChannelSink["state"]>[0];

export function identifyOperation(method: string | undefined, url: string | undefined): Operation | undefined {
  const path = URL.parse(url ?? "", "http://localhost")?.pathname ?? "";
  if (path.endsWith("/auth/v3/tenant_access_token/internal")) return "token";
  if (path.endsWith("/bot/v3/info")) return "bot";
  if (path.endsWith("/im/v1/images")) return "image";
  if (path.endsWith("/im/v1/files")) return "file";
  if (path.endsWith("/im/v1/messages")) return "send";
  const message = /\/im\/v1\/messages\/[^/]+(?:\/(.*))?$/.exec(path);
  if (!message) return;
  const sub = message[1];
  if (!sub && method === "put") return "editText";
  if (!sub && method === "patch") return "editCard";
  if (sub === "reply") return "reply";
  if (sub === "reactions") return "addReaction";
  if (sub?.startsWith("reactions/")) return "deleteReaction";
  if (sub?.startsWith("resources/")) return "download";
  if (sub === "urgent_app") return "urgent";
}

const scopePattern = /^[a-z0-9_.:-]{1,100}$/;
const permissionErrors = new Set([99991672, 99991668, 230027]);

function bracketScopes(message: string): string[] {
  for (const match of message.matchAll(/\[([^\[\]]+)\](?!\()/g)) {
    const scopes = match[1].split(/[,，]/).map(scope => scope.trim()).filter(scope => scopePattern.test(scope));
    if (scopes.length) return scopes;
  }
  return [];
}

export function permissionDetail(operation: Operation | undefined, body: unknown, code: number): string | undefined {
  if (operation === "download" && (code === 234009 || code === 234019)) return;
  const data = obj(body);
  const raw = obj(data.error).permission_violations;
  const subjects = Array.isArray(raw) ? raw.map(entry => str(obj(entry).subject)).filter(scope => scopePattern.test(scope)) : [];
  if (!subjects.length && !permissionErrors.has(code)) return;
  const candidates = subjects.length ? subjects : bracketScopes(str(data.msg));
  if (!candidates.length && code !== 99991672) return;
  const entry: { name: string; scopes?: string[] } | undefined = operation && operations[operation];
  const defaults = entry?.scopes ?? [];
  const scopes = [...new Set(candidates.length ? candidates : defaults)];
  const scope = defaults.find(candidate => scopes.includes(candidate)) ?? scopes[0];
  const choice = scopes.length > 1 ? "（推荐此项，飞书列出的权限任一即可）" : "";
  const action = "请在飞书开发者后台「权限管理」开通后「创建版本并发布」。";
  return `缺少权限${scope ? ` ${scope}` : ""}${choice}。${action}${operation === "download" ? "开通后请重发这条消息。" : ""}`;
}

const safeNetworkCodes = /^(?:E(?:CONNREFUSED|CONNRESET|PIPE|NOTFOUND|AI_AGAIN|NETUNREACH|HOSTUNREACH|ADDRNOTAVAIL|ACCES|PERM|NOENT|NOSPC|ISDIR|IO)|ERR_(?:SOCKET_CLOSED|STREAM_PREMATURE_CLOSE|CANCELED|NETWORK|TLS_[A-Z_]{1,40})|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)$/;

export function transportCode(error: unknown): string | undefined {
  const data = obj(error);
  const code = str(data.code);
  const name = str(data.name);
  if (code === "ETIMEDOUT" || code === "ECONNABORTED" || name === "TimeoutError" || name === "AbortError") return "timeout";
  return safeNetworkCodes.test(code) ? code : undefined;
}

export type Issue = { code?: number; status?: number; transportCode?: string; permission?: string };

export class Diagnostics {
  private readonly permissions = new Map<Operation, string>();
  private state?: State;
  private published?: State;
  private readonly signal: AbortSignal;
  private readonly log: FeishuOptions["log"];
  private readonly publish: (state: State) => void;

  constructor(signal: AbortSignal, log: FeishuOptions["log"], publish: (state: State) => void) {
    this.signal = signal;
    this.log = log;
    this.publish = publish;
  }

  connection(state: State): void {
    if (this.signal.aborted) return;
    this.state = state;
    if (state.status === "connected") this.connected();
    else this.report(state);
  }

  failed(operation: Operation | undefined, issue: Issue): void {
    if (!operation || this.signal.aborted || issue.transportCode === "ERR_CANCELED") return;
    const { code, status, transportCode, permission } = issue;
    const labels = [
      code && Number.isSafeInteger(code) ? `code=${code}` : "",
      status && Number.isSafeInteger(status) ? `HTTP ${status}` : "",
      transportCode ?? "",
    ].filter(Boolean);
    this.log?.("warn", `飞书${operations[operation].name}失败（${labels.join("，") || "NETWORK_ERROR"}）。`);
    if (permission && this.permissions.get(operation) !== permission) {
      this.permissions.set(operation, permission);
      this.connected();
    }
  }

  succeeded(operation: Operation | undefined): void {
    if (operation && !this.signal.aborted && this.permissions.delete(operation)) this.connected();
  }

  private connected(): void {
    if (this.state?.status !== "connected") return;
    const detail = [...new Set(this.permissions.values())].join(" ");
    this.report(detail ? { ...this.state, detail } : this.state);
  }

  private report(state: State): void {
    if (this.published?.status === state.status && this.published.detail === state.detail) return;
    this.published = state;
    this.publish(state);
  }
}

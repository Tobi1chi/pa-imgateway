import { appHeaders, botUrl, postHeaders, requestJson } from "./api.ts";
import {
  abortable, channelVersion, loadAccount, pause, readConfig, saveAccount, trustedUrl,
  type WeixinAccount, type WeixinConfig,
} from "./config.ts";

export interface LoginUi {
  askOwner(): Promise<"self" | "other">;
  showQr(content: string, kind: "bind" | "realname"): void | Promise<void>;
  askPin(attempt: number): Promise<string>;
  say(text: string): void;
}

const messages = {
  "qr-failed": "没能获取微信绑定二维码，请稍后重试。",
  "realname-denied": "实名授权未通过，无法连接。",
  "realname-timeout": "实名授权超时，请重新开始连接。",
  "realname-invalid": "绑定凭证无效，请重新开始连接。",
  "ticket-failed": "无法获取绑定凭证，连接已停止。",
  "too-many-refreshes": "二维码已失效，请稍后重新开始连接。",
  timeout: "登录超时，请重新运行 pa-weixin login。",
  aborted: "已取消微信登录。",
  "bad-response": "没能完成登录，请检查微信接口响应和本地账号文件权限。",
};

export type LoginResult =
  | { status: "confirmed"; account: WeixinAccount }
  | { status: "already-bound"; hasLocalAccount: boolean; message: string }
  | { status: "failed"; reason: keyof typeof messages; message: string };

interface LoginOptions {
  dataDir: string;
  config?: Partial<WeixinConfig>;
  ui: LoginUi;
  verifyPin?: boolean;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

class LoginFailure extends Error {
  reason: keyof typeof messages;
  constructor(reason: keyof typeof messages) {
    super(messages[reason]);
    this.reason = reason;
  }
}

interface Ticket {
  value: string;
  url: string;
  expires: number;
}

export async function loginWeixin(o: LoginOptions): Promise<LoginResult> {
  const now = o.now ?? Date.now;
  const duration = 480_000;
  const deadline = now() + duration;
  const deadlineSignal = AbortSignal.timeout(duration);
  const signal = o.signal ? AbortSignal.any([o.signal, deadlineSignal]) : deadlineSignal;
  const wait = (active = signal) => o.sleep ? abortable(o.sleep(1_000), active) : pause(1_000, active);
  const checkTime = (reason: "timeout" | "realname-timeout", expires = deadline) => {
    signal.throwIfAborted();
    if (now() >= Math.min(expires, deadline)) throw new LoginFailure(reason);
  };
  let inRealname = false;
  let ticketDeadline: AbortSignal | undefined;
  try {
    const config = readConfig(o.dataDir, o.config);
    const local = loadAccount(o.dataDir);
    checkTime("timeout");
    const owner = await abortable(o.ui.askOwner(), signal);
    let ticket: Ticket | undefined;

    if (owner === "other") {
      inRealname = true;
      const acct = async (query: Record<string, string>, active = signal) => {
        const url = new URL("/security/acct/botrealnameverifycgi", config.acctBaseUrl);
        url.search = new URLSearchParams(query).toString();
        const result = await requestJson<Record<string, unknown>>(url, {
          signal: active, headers: { Accept: "application/json" }, timeout: Math.min(10_000, config.requestTimeoutMs),
        });
        return result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : result;
      };
      for (let round = 0; round < 2; round++) {
        ticketDeadline = undefined;
        checkTime("realname-timeout");
        const fail = round === 0 ? "ticket-failed" : "realname-invalid";
        const response = await acct({ step: "get_auth_url", plugin_version: channelVersion(config) }).catch(() => {
          signal.throwIfAborted();
          throw new LoginFailure(fail);
        });
        const value = nonempty(response.bot_spam_ticket);
        const url = nonempty(response.auth_url);
        const expires = Number(response.expire_time) * 1_000;
        if (!value || !/^[0-9a-f]{32}$/i.test(value) || !url || !Number.isFinite(expires) || expires <= now()) {
          throw new LoginFailure(fail);
        }
        const candidate = { value, url, expires };
        checkTime("realname-timeout", expires);
        ticketDeadline = AbortSignal.timeout(Math.max(0, Math.ceil(Math.min(deadline, expires) - now())));
        const active = AbortSignal.any([signal, ticketDeadline]);
        await abortable(Promise.resolve(o.ui.showQr(candidate.url, "realname")), active);
        while (true) {
          checkTime("realname-timeout", expires);
          const response = await acct({ step: "query_auth_result", bot_spam_ticket: value }, active).catch(() => ({ auth_status: 0 }));
          active.throwIfAborted();
          checkTime("realname-timeout", expires);
          switch (String(response.auth_status)) {
            case "0": await wait(active); continue;
            case "1": ticket = candidate; break;
            case "2": throw new LoginFailure("realname-denied");
            case "3": if (round > 0) throw new LoginFailure("realname-invalid"); break;
            default: throw new LoginFailure("ticket-failed");
          }
          break;
        }
        if (ticket) break;
      }
      inRealname = false;
    }
    const body = {
      local_token_list: local ? [local.botToken] : [],
      ...(ticket ? { bot_spam_ticket: ticket.value } : {}),
      ...(o.verifyPin ? { bot_spam_business_data: Buffer.from('{"verify_pin":1}').toString("base64") } : {}),
    };
    const qrUrl = botUrl(config.apiBaseUrl, "get_bot_qrcode");
    qrUrl.searchParams.set("bot_type", "3");
    let riskHintShown = false;
    for (let count = 1; count <= 3; count++) {
      checkTime("timeout");
      if (count > 1 && ticket && ticket.expires - now() < 60_000) throw new LoginFailure("too-many-refreshes");
      const qr = await requestJson<Record<string, unknown>>(qrUrl, {
        signal, timeout: config.requestTimeoutMs, headers: postHeaders(config), body,
      }).catch(() => {
        signal.throwIfAborted();
        throw new LoginFailure("qr-failed");
      });
      const code = nonempty(qr.qrcode);
      const content = nonempty(qr.qrcode_img_content);
      if (!code || !content) throw new LoginFailure("qr-failed");
      await abortable(Promise.resolve(o.ui.showQr(content, "bind")), signal);
      const shownAt = now();
      let base = config.apiBaseUrl;
      let pin: string | undefined;
      let attempt = 1;
      while (true) {
        checkTime("timeout");
        const url = botUrl(base, "get_qrcode_status");
        url.searchParams.set("qrcode", code);
        if (pin) url.searchParams.set("verify_code", pin);
        const response = await requestJson<Record<string, unknown>>(url, {
          signal, headers: appHeaders(config), timeout: 35_000,
        }).catch((): Record<string, unknown> => ({ status: "wait" }));
        checkTime("timeout");
        const status = nonempty(response.status);
        if (status?.includes("need_verifycode")) {
          do {
            checkTime("timeout");
            pin = (await abortable(o.ui.askPin(attempt), signal)).trim();
          } while (!/^\d+$/.test(pin));
          attempt++;
          continue;
        }
        if (status === "expired" || status === "verify_code_blocked") break;
        if (status === "confirmed") {
          const botToken = nonempty(response.bot_token);
          const ilinkBotId = nonempty(response.ilink_bot_id);
          if (!botToken || !ilinkBotId) throw new LoginFailure("bad-response");
          const account: WeixinAccount = {
            version: 1, botToken, ilinkBotId,
            baseUrl: trustedUrl(response.baseurl, config)?.replace(/\/$/, "") ?? config.apiBaseUrl,
            ilinkUserId: nonempty(response.ilink_user_id) ?? "",
            savedAt: new Date(now()).toISOString(),
          };
          saveAccount(o.dataDir, account);
          return { status: "confirmed", account };
        }
        if (status === "binded_redirect") return {
          status: "already-bound", hasLocalAccount: !!local,
          message: local ? "微信说已经绑定，本机的登录还能用，不用重新扫码。"
            : "微信说已经绑定，请先在微信里解绑，再重新扫码。",
        };
        if (status === "scaned") pin = undefined;
        else if (status === "scaned_but_redirect") {
          const host = nonempty(response.redirect_host);
          if (host) {
            const protocol = new URL(config.apiBaseUrl).protocol;
            const target = trustedUrl(host.includes("://") ? host : `${protocol}//${host}`, config);
            if (target) base = new URL(target).origin;
          }
        } else if (status === "wait") {
          if (!riskHintShown && now() - shownAt >= 60_000) {
            riskHintShown = true;
            o.ui.say("如果手机提示‘运行环境存在风险’，是微信拦下了这次连接。请先停下，不要反复扫码。");
          }
        } else {
          throw new LoginFailure("bad-response");
        }
        await wait();
      }
    }
    throw new LoginFailure("too-many-refreshes");
  } catch (error) {
    const reason = o.signal?.aborted ? "aborted"
      : deadlineSignal.aborted ? (inRealname ? "realname-timeout" : "timeout")
        : inRealname && ticketDeadline?.aborted ? "realname-timeout"
          : error instanceof LoginFailure ? error.reason : "bad-response";
    return { status: "failed", reason, message: messages[reason] };
  }
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

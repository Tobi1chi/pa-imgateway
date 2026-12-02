import Schema from "@deepseek-ai/schemastery";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { hostConfig, type DeepPartial, type HostConfig } from "@pa-imgateway/core";

export interface ApprovalRules {
  externalMail: boolean;
  submitForm: boolean;
  browserLogin: boolean;
  deleteFile: boolean;
}
export const defaultRules: ApprovalRules = { externalMail: true, submitForm: true, browserLogin: true, deleteFile: false };
export type Config = Omit<DeepPartial<HostConfig>, "approval"> & {
  dataDir?: string;
  approval?: DeepPartial<HostConfig["approval"]> & { rules?: Partial<ApprovalRules> | { get(): ApprovalRules } };
};

const defaults = hostConfig();
const choice = <T extends string>(values: T[]) => Schema.union(values);
const positive = () => Schema.number().min(1);

export const configSchema = Schema.object({
  dataDir: Schema.string(),
  mainSessionId: Schema.string().default(defaults.mainSessionId),
  pairing: Schema.object({
    ttlMs: positive().default(defaults.pairing.ttlMs),
    replyCooldownMs: Schema.number().min(0).default(defaults.pairing.replyCooldownMs),
    codeLength: Schema.natural().min(4).max(16).default(defaults.pairing.codeLength),
  }),
  group: choice(["mention-only", "all", "off"]).default(defaults.group),
  approval: Schema.object({
    timeoutMs: positive().default(defaults.approval.timeoutMs),
    style: choice(["detail", "compact"]).default(defaults.approval.style),
    showArguments: Schema.boolean().default(true),
    allowRevise: Schema.boolean().default(false),
    rules: Schema.object({
      externalMail: Schema.boolean().default(true), submitForm: Schema.boolean().default(true),
      browserLogin: Schema.boolean().default(true), deleteFile: Schema.boolean().default(false),
    }).default(defaultRules).volatile(),
  }),
  topics: choice(["quote", "thread", "off"]).default(defaults.topics),
  delivery: Schema.object({
    order: Schema.tuple([Schema.const("preferred"), Schema.const("recent")]),
    channelOrder: Schema.array(Schema.string()),
    retryBaseMs: positive().default(defaults.delivery.retryBaseMs),
    retryMaxMs: positive().default(defaults.delivery.retryMaxMs),
    switchAfterMs: Schema.number().min(0).default(defaults.delivery.switchAfterMs),
    sendTimeoutMs: positive().default(defaults.delivery.sendTimeoutMs),
    minUploadBytesPerSecond: positive().default(defaults.delivery.minUploadBytesPerSecond),
    attachmentWaitMs: Schema.number().min(0).default(defaults.delivery.attachmentWaitMs),
    orderHoldMs: Schema.number().min(0).default(defaults.delivery.orderHoldMs),
    unsupportedMaxAttempts: Schema.natural().min(1).default(defaults.delivery.unsupportedMaxAttempts),
    onUnknown: choice(["hold", "switch"]).default(defaults.delivery.onUnknown),
    target: Schema.union([Schema.const("dm"), Schema.dict(Schema.string())]).default("dm"),
  }),
  voice: Schema.object({ transcribeTimeoutMs: positive().default(defaults.voice.transcribeTimeoutMs) }),
  typing: Schema.boolean().default(true),
  retention: Schema.object({
    inboundBodyDays: Schema.number().min(0).default(defaults.retention.inboundBodyDays),
    inboundIdDays: Schema.number().min(0).default(defaults.retention.inboundIdDays),
    outboundDays: Schema.number().min(0).default(defaults.retention.outboundDays),
  }),
});

export function paDataDir() { return process.env.PA_DATA_DIR ?? dshHomePath("pa"); }

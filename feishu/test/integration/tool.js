// Synthetic tool and approval hook based on the MIT-licensed host integration fixture.
import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "pa-feishu-integration-tool";
export const inject = ["tools", "paImGateway"];

export function apply(ctx) {
  ctx.logger.exporter({
    export({ type, args: [message] }) {
      if (type === "warn" && typeof message === "string" && message.startsWith("飞书下载附件失败")) {
        process.send?.({ feishuWarning: message });
      }
    },
  });
  ctx.tools.register(defineTool({
    name: "fixture_send",
    description: "Pretend to send a message in the integration test",
    parameters: { recipient: { type: "string", required: true } },
    output: { schema: { type: "string" }, render: (_input, result) => [{ type: "text", text: result }] },
    async execute() {
      process.send?.({ toolExecuted: true });
      return "done";
    },
  }));
  ctx.on("tools/pre-execute", async (execution, next) => execution.name === "fixture_send"
    ? { kind: "ask", reason: "确认发送这一条测试消息" } : next());
  process.send?.({ ready: true });
}

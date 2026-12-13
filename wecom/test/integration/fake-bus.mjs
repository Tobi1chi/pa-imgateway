import { appendFileSync } from "node:fs";

function record(kind, detail) {
  appendFileSync(process.env.WECOM_TEST_EVENTS, JSON.stringify({ kind, detail }) + "\n");
}

export const name = "wecom-test-bus";

export function apply(ctx) {
  const keepAlive = setInterval(() => {}, 1_000);
  ctx.effect(() => () => { clearInterval(keepAlive); });
  if (process.env.WECOM_TEST_WITHHOLD_BUS) {
    record("bus-withheld");
    return;
  }
  ctx.provide("paImGateway", {
    unavailable(id, detail) {
      record("unavailable", { id, detail });
      return () => record("unavailable-canceled");
    },
    register(adapter) {
      record("registered", adapter.id);
      void adapter.start({
        state(status) { record("state", status); },
        async message(m) {
          record("message", m);
          if (m.text === "typing-before-stop") {
            await adapter.typing(m.conversation);
            return;
          }
          const result = await adapter.send({ key: "test-reply", conversation: m.conversation, replyTo: m.id, text: "已收到" });
          record("reply", result);
          const card = await adapter.send({ key: "test-card", conversation: m.conversation, text: "继续吗？",
            buttons: [{ id: "dsh.yes", label: "继续" }] });
          record("card", card);
        },
        async action(action) {
          record("action", action);
          const result = await adapter.edit(action.conversation, action.messageId,
            { key: "test-edit", conversation: action.conversation, text: "选好了" });
          record("edit", result);
        },
      }).catch(error => record("start-error", error.message));
      // Stopping the adapter is deliberately the WeCom plugin's responsibility.
      return () => record("unregistered", adapter.id);
    },
  });
}

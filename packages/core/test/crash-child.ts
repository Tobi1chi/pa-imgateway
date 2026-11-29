import { createChannelHost } from "../src/index.ts";
import { FakeAdapter, FakePlatform } from "../../conformance/src/fake.ts";

const [dataDir, idempotent] = process.argv.slice(2);
const host = createChannelHost({ dataDir, config: { relay: { streamFirstMs: 2, streamEveryMs: 2 } }, main: { async followup(m) {
  if (m.text === "落库以后杀进程") return new Promise<void>(() => {});
} } });
const platform = new FakePlatform(dataDir);
const adapter = new FakeAdapter(platform, { idempotentSend: idempotent === "true" });
const send = adapter.send.bind(adapter);
adapter.send = async m => {
  if (m.key !== "crash") return send(m);
  process.send!("in-send");
  return new Promise(() => {});
};
host.register(adapter);
await platform.injectText("配对");
await host.drain();
host.pairing.confirm(host.pairing.list()[0].code);
await host.drain();
setInterval(() => {}, 1000);
if (idempotent === "inbound") {
  await platform.injectText("落库以后杀进程");
  await platform.injectText("紧接着的第二条");
  process.send!("in-followup");
} else if (idempotent === "stream") {
  const id = await platform.injectText("会不会中断");
  const edit = adapter.edit.bind(adapter);
  adapter.edit = async (conversation, messageId, message) => {
    const result = await edit(conversation, messageId, message);
    if (message.text === "最近一段…") process.send!({ draft: messageId });
    return result;
  };
  host.relay.begin({ turnId: "crash-stream", messageIds: [id] });
  host.relay.delta("crash-stream", "先写一段");
  while (!platform.sent().some(item => item.message.partial)) await new Promise(resolve => setTimeout(resolve, 2));
  host.relay.delta("crash-stream", "最近一段");
} else {
  await host.deliver({ key: "crash", text: "崩溃中", urgent: false });
}

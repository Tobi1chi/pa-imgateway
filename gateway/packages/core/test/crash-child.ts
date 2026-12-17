import { fail as invariantFailure } from "node:assert/strict";
import { createChannelHost } from "../src/index.ts";
import { FakeAdapter, FakePlatform } from "../../conformance/src/fake.ts";

const [dataDir, idempotent] = process.argv.slice(2);
const host = createChannelHost({ dataDir, main: { async followup(m) {
  if (m.text === "落库以后杀进程") return new Promise<void>(() => {});
} } });
const platform = new FakePlatform(dataDir);
const adapter = new FakeAdapter(platform, { idempotentSend: idempotent === "true" });
const send = adapter.send.bind(adapter);
adapter.send = async m => {
  if (m.key !== "crash") return send(m);
  (process.send ?? invariantFailure("Expected process.send")).bind(process)("in-send");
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
  (process.send ?? invariantFailure("Expected process.send")).bind(process)("in-followup");
} else {
  await host.deliver({ key: "crash", text: "崩溃中", urgent: false });
}

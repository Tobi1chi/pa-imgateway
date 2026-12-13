import { access, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { createAppAdapter, createPairCode, Store, type AppAdapter, type ChannelAdapter, type OutboundMessage } from "../src/core/index.ts";
import { eventually, fakeWebServer, FakePhone, type Frame } from "./fake.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC", "base64");

interface Injection { senderId?: string }

/**
 * The "platform" is a set of fake phones. A phone's device id doubles as the suite's conversation
 * and sender alias ("dm", "alice", "dm-3"), so no id translation is needed.
 */
async function createHarness({ dataDir }: { t: TestContext; dataDir: string }) {
  const server = await fakeWebServer();
  const phones = new Map<string, FakePhone>();
  const injections = new Map<string, { phone: FakePhone; frame: Frame }>();
  const adapters: AppAdapter[] = [];
  let running = false;

  async function phoneFor(id: string) {
    let phone = phones.get(id);
    if (phone) return phone;
    phone = new FakePhone(server, id);
    phones.set(id, phone);
    const store = new Store(dataDir);
    const { code } = createPairCode(store, Date.now(), 60_000);
    store.close();
    await phone.pair(code);
    phone.stayOnline = true;
    await phone.connect();
    return phone;
  }

  function channel(): ChannelAdapter {
    const actual = createAppAdapter({ stateDir: dataDir, webServer: server.webServer, config: { ackTimeoutMs: 1_000 } });
    adapters.push(actual);
    return {
      ...actual,
      async start(sink) {
        await actual.start(sink);
        running = true;
        const phone = await phoneFor("dm");
        if (!phone.connected) {
          phone.stayOnline = true;
          phone.connect().catch(() => {});
        }
      },
      async stop() {
        running = false;
        await actual.stop();
      },
      async send(message: OutboundMessage) {
        if (running && !phones.has(message.conversation)) await phoneFor(message.conversation);
        return actual.send(message);
      },
    };
  }

  async function inject(text: string, options: Injection = {}, attachments: object[] = []) {
    const phone = await phoneFor(options.senderId ?? "dm");
    const clientId = crypto.randomUUID();
    const frame: Frame = { t: "message", clientId, text, attachments };
    phone.submit(frame);
    const id = `app:local:${phone.id}:${clientId}`;
    injections.set(id, { phone, frame });
    return id;
  }

  async function injectUpload(bytes: Buffer, mime: string, kind: "image" | "file", name: string, options?: Injection) {
    const phone = await phoneFor(options?.senderId ?? "dm");
    const { body } = await phone.upload(bytes, mime, name);
    return inject("", options, [{ id: body.id!, kind, mime, name }]);
  }

  const offline = async () => {
    for (const phone of phones.values()) await phone.disconnect();
    await eventually(() => server.openSockets() === 0);
  };

  let closing: Promise<void> | undefined;
  return {
    adapter: channel(),
    restart: async () => channel(),
    stop: () => closing ??= (async () => {
      for (const phone of phones.values()) await phone.disconnect();
      for (const adapter of adapters) await adapter.stop();
      await server.close();
      await rm(dataDir, { recursive: true, force: true });
    })(),
    platform: {
      injectText: (text: string, options?: Injection) => inject(text, options),
      injectImage: (options?: Injection) => injectUpload(PNG, "image/png", "image", "photo.png", options),
      injectFile: (options?: Injection) => injectUpload(Buffer.from("fixture"), "text/plain", "file", "test.txt", options),
      async redeliver(id: string) {
        const injected = injections.get(id);
        if (injected) injected.phone.resend(injected.frame.clientId, injected.frame);
      },
      async clickButton(messageId: string, buttonId: string) {
        const phone = [...phones.values()].find(p => p.durable.has(`deliver:${messageId}`));
        phone?.action(messageId, buttonId);
      },
      sent() {
        return [...phones.values()].flatMap(phone => {
          const seen = new Set<string>();
          return phone.frames.filter(frame => frame.t === "deliver" && !seen.has(frame.key) && seen.add(frame.key)).map(frame => ({
            messageId: frame.key as string,
            message: {
              key: String(frame.key).replace(/#\d+$/, ""), conversation: phone.id, text: frame.text as string,
              ...(frame.attachments ? { attachments: (frame.attachments as Frame[]).map(a => ({ kind: a.kind, path: a.id, mime: a.mime })) } : {}),
            } as OutboundMessage,
          }));
        });
      },
      async failNext(kind: string) {
        const phone = phones.get("dm");
        if (kind === "auth") {
          // A device unpaired on the host: the phone is still known to the harness, the token is gone.
          await adapters.at(-1)!.revoke("dm");
          await eventually(() => phone?.closeCode === 4401);
          if (phone) phone.stayOnline = false;
          return;
        }
        // The only other failure a phone can cause on demand: it is not connected.
        await phone?.disconnect();
        await eventually(() => server.openSockets() === 0);
      },
      disconnect: offline,
      reconnect() {
        for (const phone of phones.values()) {
          phone.stayOnline = true;
          phone.connect().catch(() => {});
        }
      },
      acks: () => [...injections].flatMap(([id, { phone, frame }]) => phone.accepted.has(frame.clientId) ? [id] : []),
      connections: () => server.openSockets(),
    },
  };
}

const override = process.env.PA_CONFORMANCE_SUITE;
const suite = override ? pathToFileURL(resolve(override))
  : new URL("../../gateway/packages/conformance/src/index.ts", import.meta.url);
const available = await access(suite).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
  throw error;
});
if (available) {
  const { defineConformance } = await import(suite.href) as {
    defineConformance(name: string, create: typeof createHarness, options?: { failures?: string[] }): void;
  };
    // Per protocol.md an unacknowledged send is withdrawn and reported as "network", never "unknown",
  // so the suite's "timeout → unknown" case does not apply; the other platform errors cannot occur.
  defineConformance("手机 App 通道一致性", createHarness, { failures: ["network", "auth"] });
} else {
  test("手机 App 通道一致性", { skip: "找不到网关一致性套件，可用 PA_CONFORMANCE_SUITE 指定源码入口。" }, () => {});
}

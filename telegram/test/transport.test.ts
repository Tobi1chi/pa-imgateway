import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { InputFile } from "grammy";
import { TelegramTransport } from "../src/core/transport.ts";
import { eventually, fakeConnect, fakeSocks, fakeTcp, fixture, ok, outgoing, reject, sink, untilClosed, update } from "./fake.ts";

test("直连、HTTP CONNECT 和 SOCKS5 复用幂等请求，发新消息时各用新连接", async t => {
  const { api, config, directory } = await fixture(t);
  const connect = await fakeConnect(t, api.port);
  const socks = await fakeSocks(t, api.port);
  const localFile = join(directory, "source.txt");
  await writeFile(localFile, "文件内容");
  api.files.set("pooled", "文件内容");

  for (const proxy of ["direct", `http://127.0.0.1:${connect.port}`, `socks5h://127.0.0.1:${socks.port}`]) {
    const transport = new TelegramTransport({ config: { ...config, proxy }, stateDir: directory });
    const signal = new AbortController().signal;
    const first = api.calls.length;
    try {
      await transport.call(signal, (api, sig) => api.getMe(sig));
      await transport.call(signal, (api, sig) => api.getWebhookInfo(sig));
      await transport.call(signal, (api, sig) => api.deleteWebhook({ drop_pending_updates: false }, sig));
      await transport.call(signal, (api, sig) => api.getUpdates({ timeout: 0 }, sig));
      await transport.call(signal, (api, sig) => api.getFile({ file_id: "pooled" }, sig));
      const download = join(directory, `download-${first}.txt`);
      await transport.download("files/pooled", download, 100, 12, signal);
      assert.equal(await readFile(download, "utf8"), "文件内容");
      await transport.call(signal, (api, sig) => api.editMessageText({ chat_id: 72, message_id: 1, text: "第一段" }, sig));
      await transport.call(signal, (api, sig) => api.editMessageCaption({ chat_id: 72, message_id: 2, caption: "图片说明" }, sig));
      await transport.call(signal, (api, sig) => api.deleteMessage({ chat_id: 72, message_id: 2 }, sig));
      await transport.call(signal, (api, sig) => api.sendChatAction({ chat_id: 72, action: "typing" }, sig));
      await transport.call(signal, (api, sig) => api.answerCallbackQuery({ callback_query_id: "fake" }, sig));
      const reused = api.calls.slice(first);
      assert.equal(new Set(reused.map(call => call.socketId)).size, 1, proxy);

      await transport.call(signal, (api, sig) => api.sendMessage({ chat_id: 72, text: "一条" }, sig));
      await transport.call(signal, (api, sig) => api.sendRichMessage({
        chat_id: 72, rich_message: { blocks: [{ type: "paragraph", text: "富文本" }] },
      }, sig));
      await transport.call(signal, (api, sig) => api.sendDocument({
        chat_id: 72, document: new InputFile(localFile),
      }, sig));
      await transport.call(signal, (api, sig) => api.sendChatAction({ chat_id: 72, action: "typing" }, sig));
      const last = api.calls.slice(first + reused.length);
      assert.equal(last.at(-1)?.socketId, reused[0].socketId);
      assert.equal(new Set(last.map(call => call.socketId)).size, 4);
    } finally {
      transport.close();
    }
    await eventually(() => api.openSockets === 0);
  }
  assert.equal(connect.records.length, 4);
  assert.equal(socks.records.length, 4);
});

test("适配器 stop 关闭空闲池，再 start 可以建立新连接", async t => {
  const { api, adapter } = await fixture(t);
  const proxy = await fakeConnect(t, api.port);
  const channel = adapter({ proxy: `http://127.0.0.1:${proxy.port}` });
  await channel.typing!("72");
  const first = api.log("sendChatAction")[0].socketId;
  assert.equal(api.openSockets, 1);
  await channel.stop();
  await eventually(() => api.openSockets === 0 && proxy.controls.closed === 1);
  const input = sink();
  await channel.start(input.consumer);
  await eventually(() => input.states.at(-1)?.status === "connected");
  assert.notEqual(api.log("getMe")[0].socketId, first);
});

test("幂等编辑只在连接断开时换新连接重试一次", async t => {
  const { api, adapter } = await fixture(t);
  const proxy = await fakeConnect(t, api.port);
  const channel = adapter({ proxy: `http://127.0.0.1:${proxy.port}`, requestTimeoutMs: 180 });
  await channel.typing!("72");
  api.hooks.set("editMessageText", (call, res) => {
    if (api.log("editMessageText").length === 1) res.destroy();
    else return api.respond(call, res);
  });
  assert((await channel.edit!("72", "3", outgoing("reset", "重置后恢复"))).ok);
  const [first, retry] = api.log("editMessageText");
  assert.equal(first.socketId, api.log("sendChatAction")[0].socketId);
  assert.notEqual(first.socketId, retry.socketId);

  api.hooks.set("editMessageText", (_call, res) => { res.destroy(); });
  const resets = await channel.edit!("72", "3", outgoing("always-reset", "持续断开"));
  assert(!resets.ok && resets.reason === "unknown");
  assert.equal(api.log("editMessageText").length, 4);

  api.hooks.set("editMessageText", (_call, res) => reject(res, 502, "bad gateway"));
  const httpFailure = await channel.edit!("72", "3", outgoing("http-failure", "服务端错误"));
  assert(!httpFailure.ok && httpFailure.reason === "unknown");
  assert.equal(api.log("editMessageText").length, 5);

  api.hooks.set("editMessageText", (_call, res) => untilClosed(res));
  const timeout = await channel.edit!("72", "3", outgoing("timeout", "超时"));
  assert(!timeout.ok && timeout.reason === "unknown");
  assert.equal(api.log("editMessageText").length, 6);
});

test("直连 TLS 在握手处被重置或超时仍属于肯定没发出", async t => {
  const { api, adapter } = await fixture(t);
  let reset = true;
  let handshakeCount = 0;
  const port = await fakeTcp(t, socket => {
    socket.once("data", chunk => {
      assert.equal(chunk[0], 22);
      handshakeCount++;
      if (reset) socket.resetAndDestroy();
    });
  });
  const channel = adapter({ apiRoot: `https://127.0.0.1:${port}`, requestTimeoutMs: 100 });
  for (const key of ["tls-reset", "tls-timeout"]) {
    const before = handshakeCount;
    const result = await channel.send(outgoing(key, "握手未完成"));
    assert(!result.ok && result.reason === "network");
    assert.equal(handshakeCount - before, 3);
    reset = false;
  }
  assert.equal(api.calls.length, 0);
});

test("慢代理上传和下载可以超过旧的固定超时并保留完整文件", async t => {
  const { api, adapter, directory } = await fixture(t);
  const proxy = await fakeConnect(t, api.port);
  const channel = adapter({ proxy: `http://127.0.0.1:${proxy.port}`, requestTimeoutMs: 120 });
  const oldDeadline = 120 * 4;
  api.multipartReadDelayMs = 85;
  const localFile = join(directory, "slow-upload.txt");
  const upload = "u".repeat(512 * 1024);
  await writeFile(localFile, upload);
  const before = Date.now();
  const sent = await channel.send(outgoing("slow-upload", "", {
    attachments: [{ kind: "file", mime: "text/plain", path: localFile }],
  }));
  assert(sent.ok);
  assert(Date.now() - before > oldDeadline);
  assert(api.log("sendDocument")[0].multipart?.includes(upload));

  const piece = "d".repeat(12 * 1024);
  api.files.set("slow-download", piece.repeat(4));
  api.hooks.set("download", async (_call, res) => {
    res.writeHead(200, { "content-length": 4 * piece.length });
    for (let i = 0; i < 4; i++) {
      await sleep(145);
      if (res.destroyed) return;
      res.write(piece);
    }
    res.end();
  });
  api.add(update(1, { text: undefined, document: { file_id: "slow-download", file_unique_id: "slow" } }));
  const input = sink();
  await channel.start(input.consumer);
  const delivered = await eventually(() => input.messages[0]);
  const [download] = api.log("download");
  assert.equal(api.log("download").length, 1);
  assert(Date.now() - download.at > oldDeadline);
  assert.equal(await readFile(delivered.attachments[0].path, "utf8"), piece.repeat(4));
  assert.equal(api.log("getFile")[0].socketId, download.socketId);
});

test("连接断开后下载用新连接重试并清掉上一轮的临时文件", async t => {
  const { api, config, directory } = await fixture(t);
  const transport = new TelegramTransport({ config, stateDir: directory });
  t.after(() => transport.close());
  const signal = new AbortController().signal;
  await transport.call(signal, (api, sig) => api.getMe(sig));
  api.hooks.set("download", async (_call, res) => {
    const first = api.log("download").length === 1;
    res.writeHead(200, { "content-length": 6 });
    if (first) {
      res.write("xxx");
      await sleep(25);
      res.destroy();
    } else {
      res.end("abcdef");
    }
  });
  const destination = join(directory, "received.part");
  await transport.download("files/test", destination, 100, 6, signal);
  assert.equal(await readFile(destination, "utf8"), "abcdef");
  const [failed, retried] = api.log("download");
  assert.equal(failed.socketId, api.log("getMe")[0].socketId);
  assert.notEqual(failed.socketId, retried.socketId);
});

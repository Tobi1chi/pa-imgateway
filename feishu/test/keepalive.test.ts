import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { after, test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { ApiError, FeishuHttp, IM, messagePath } from "../src/http.ts";
import { createFeishuAdapter, type SendResult } from "../src/index.ts";
import { MediaTransfer, MiB } from "../src/timing.ts";
import { APP_ID, FakeFeishu, FAKE_SECRET } from "./fake-feishu/server.ts";

const bot = "/open-apis/bot/v3/info";
const token = "/open-apis/auth/v3/tenant_access_token/internal";
const messages = IM + "/messages";
const emoji = { reaction_type: { emoji_type: "Typing" } };
const text = { msg_type: "text", content: '{"text":"hello"}' };
const wire = (uuid: string) => ({ ...text, uuid, receive_id: "oc_test" });
const output = (key: string, replyTo?: string) => ({ key, conversation: "oc_test", text: key, replyTo });
const config = { appId: APP_ID, appSecret: FAKE_SECRET, rateLimits: { conversationQps: 500, appQps: 500 } };
type Request = FakeFeishu["requests"][number];
type Fault = ReturnType<NonNullable<FakeFeishu["fault"]>>;
let tls: { cert: string; key: string } | undefined;
let originalCAs: string[] | undefined;
after(() => { if (originalCAs) setDefaultCACertificates(originalCAs); });

function directory(label: string) {
  mkdirSync(".tmp", { recursive: true, mode: 0o700 });
  return mkdtempSync(resolve(".tmp", label + "-"));
}

function credentials(secure: boolean) {
  if (!secure || tls) return secure ? tls : undefined;
  const dir = directory("keepalive-tls");
  const key = join(dir, "fixture.key");
  const cert = join(dir, "fixture.crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-batch", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
  tls = { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") };
  originalCAs = getCACertificates("default");
  setDefaultCACertificates([...originalCAs, tls.cert]);
  return tls;
}

async function fixture(t: TestContext, secure: boolean, timeout = 350) {
  const server = new FakeFeishu(credentials(secure));
  await server.start();
  const controller = new AbortController();
  const stopping = new AbortController();
  const options = { ...config, domain: server.url };
  const http = new FeishuHttp(options, controller.signal, timeout, stopping.signal);
  t.after(async () => {
    controller.abort();
    await server.stop();
  });
  return { server, http, options, stopping };
}

function success(result: SendResult) {
  if (!result.ok) assert.fail(result.reason + ": " + result.detail);
  return result.messageIds;
}

const failure = (reason: string) => (error: unknown) => error instanceof ApiError && error.result.reason === reason;

function freshAttempt(requests: Request[], firstSocket?: number) {
  assert.equal(requests.length, 2);
  if (firstSocket !== undefined) assert.equal(requests[0].socketId, firstSocket);
  assert.notEqual(requests[0].socketId, requests[1].socketId);
  assert.equal(requests[1].connection, "close");
}

async function warm(http: FeishuHttp, server: FakeFeishu) {
  await http.request("GET", bot);
  return (server.requests.at(-1) ?? assert.fail("Expected server.requests.at")).socketId;
}

for (const secure of [false, true]) {
  const protocol = secure ? "HTTPS" : "HTTP";

  test(`${protocol} 复用连接处理前断开会重发，处理后断开按同一 UUID 去重并清掉发送意图`, async t => {
    const { server, options } = await fixture(t, secure);
    const dataDir = directory("keepalive-adapter");
    const adapter = createFeishuAdapter({ dataDir, config: options, timeouts: { httpMs: 400 } });
    t.after(() => adapter.stop());
    let state = "";
    await adapter.start({ message: async () => {}, action: async () => {}, state: s => { state = s.status; } });
    assert.equal(state, "connected");
    const db = new DatabaseSync(join(dataDir, "feishu.sqlite"));
    t.after(() => db.close());

    for (const drop of ["before", "after"] as const) {
      const [anchor] = success(await adapter.send(output("warm-" + drop)));
      const recent = server.requests.findLast(req => req.path === messages);
      assert.ok(recent != null);
      const target = drop === "after" ? messagePath(anchor) + "/reply" : messages;
      const before = server.requests.length;
      const published = server.published.length;
      server.fault = req => req.path === target && req.socketId === recent.socketId ? { drop } : undefined;
      const message = output(drop, drop === "after" ? anchor : undefined);
      const [id] = success(await adapter.send(message));
      const attempts = server.requests.slice(before).filter(req => req.path === target);
      freshAttempt(attempts, recent.socketId);
      assert.ok(attempts[0].body.uuid);
      assert.deepEqual(attempts[0].body, attempts[1].body);
      assert.equal(server.published.length, published + 1);
      const part = db.prepare("SELECT message_id, unknown_at FROM parts WHERE send_key=?").get(message.key);
      assert.equal(part?.message_id, id);
      assert.equal(part?.unknown_at, null);
      server.fault = undefined;
    }
  });

  test(`${protocol} 新连接也断开时只尝试两次，失败后保留一小时去重记录`, async t => {
    const { server, options } = await fixture(t, secure);
    let now = Date.now();
    server.now = () => now;
    const dataDir = directory("keepalive-unknown");
    const adapter = createFeishuAdapter({ dataDir, config: options, now: () => now });
    t.after(() => adapter.stop());
    await adapter.start({ message: async () => {}, action: async () => {}, state() {} });
    const db = new DatabaseSync(join(dataDir, "feishu.sqlite"));
    t.after(() => db.close());

    for (const retryFault of [{ drop: "before" }, { status: 429 }] as Fault[]) {
      const kind = retryFault?.status ? "rate-limited" : "unknown";
      success(await adapter.send(output("warm-" + kind)));
      const firstSocket = (server.requests.findLast(req => req.path === messages) ?? assert.fail("Expected server.requests.findLast")).socketId;
      const before = server.requests.length;
      const pending = output(kind);
      server.fault = req => req.path !== messages ? undefined : req.socketId === firstSocket ? { drop: "after" } : retryFault;
      const result = await adapter.send(pending);
      assert.equal(result.ok ? "sent" : result.reason, kind);
      freshAttempt(server.requests.slice(before).filter(req => req.path === messages), firstSocket);
      assert.equal(db.prepare("SELECT unknown_at FROM parts WHERE send_key=?").get(kind)?.unknown_at, now);
      server.fault = undefined;
      now += 3_600_000;
      const expired = await adapter.send(pending);
      assert.equal(expired.ok ? "sent" : expired.reason, "unknown");
      assert.equal(server.requests.length, before + 2);
    }
  });

  test(`${protocol} 多条空闲连接同时失效时，重试直接绕过整个池`, async t => {
    const { server, http } = await fixture(t, secure);
    await warm(http, server);
    server.fault = req => req.query.has("parallel") ? { pause: 50 } : undefined;
    await Promise.all([0, 1, 2].map(i => http.request("GET", bot, { params: { parallel: String(i) } })));
    const stale = new Set(server.requests.filter(req => req.query.has("parallel")).map(req => req.socketId));
    assert.equal(stale.size, 3);
    const before = server.requests.length;
    server.fault = req => stale.has(req.socketId) ? { drop: "before" } : undefined;
    await http.request("POST", messages, { data: wire("all-stale") });
    const attempts = server.requests.slice(before);
    freshAttempt(attempts);
    assert.ok(stale.has(attempts[0].socketId));
    assert.ok(!stale.has(attempts[1].socketId));
  });

  test(`${protocol} 取令牌、资源 GET、全量 PATCH/PUT 与两种 multipart 上传可重发`, async t => {
    const { server, http } = await fixture(t, secure);
    async function replay(path: string, send: () => Promise<unknown>, drop: "before" | "after" = "before") {
      const socket = await warm(http, server);
      const before = server.requests.length;
      server.fault = req => req.path === path && req.socketId === socket ? { drop } : undefined;
      const result = await send();
      const attempts = server.requests.slice(before).filter(req => req.path === path);
      freshAttempt(attempts, socket);
      server.fault = undefined;
      return { result, attempts };
    }

    await replay(token, () => {
      http.cache.clear();
      return http.request("GET", bot);
    });
    const resource = messagePath("om_fixture") + "/resources/asset";
    server.resources.set("asset", { body: Buffer.from("resource-fixture"), mime: "application/octet-stream" });
    const { result } = await replay(resource, async () => {
      const transfer = new MediaTransfer(http.signal, http.stallMs, 16);
      try {
        const { stream } = await http.request<{ stream: AsyncIterable<Buffer> }>("GET", resource, { download: true, transfer });
        const chunks: Buffer[] = [];
        for await (const data of stream) chunks.push(data);
        return Buffer.concat(chunks).toString();
      } finally {
        transfer.close();
      }
    });
    assert.equal(result, "resource-fixture");

    const { data } = await http.request<{ data: { message_id: string } }>("POST", messages, { data: wire("edit-base") });
    const edit = messagePath(data.message_id);
    for (const method of ["PATCH", "PUT"]) {
      const body = { ...text, content: JSON.stringify({ text: method }) };
      await replay(edit, () => http.request(method, edit, { data: body }), "after");
      assert.equal(server.messages.get(data.message_id)?.content, body.content);
    }
    for (const [endpoint, field] of [["files", "file"], ["images", "image"]]) {
      const path = IM + "/" + endpoint;
      const file = new File(["multipart contents"], "fixture.txt", { type: "text/plain" });
      const { attempts } = await replay(path, () => {
        const transfer = new MediaTransfer(http.signal, http.stallMs, file.size);
        return http.request("POST", path, {
          data: { [field]: file, file_name: "fixture.txt" }, multipart: true, transfer,
        }).finally(() => transfer.close());
      }, "after");
      for (const request of attempts) {
        assert.match(request.multipart, /filename="fixture\.txt"\r\nContent-Type: text\/plain\r\n\r\nmultipart contents\r\n/);
      }
    }
  });

  if (secure) test("HTTPS 上的上传按实际写入进展续期，服务端停读会超时", async t => {
    const { server, http } = await fixture(t, secure);
    const file = new File([Buffer.alloc(30 * MiB)], "large.dat");
    const submit = () => {
      const transfer = new MediaTransfer(http.signal, 350, file.size);
      return http.request("POST", IM + "/files", {
        data: { file, file_name: file.name, file_type: "stream" }, multipart: true, transfer,
      }).finally(() => transfer.close());
    };
    server.uploadThrottle = { bytes: 2 * MiB, delayMs: 65 };
    const started = performance.now();
    await submit();
    assert.ok(performance.now() - started > 650);
    server.uploadThrottle.beforeMs = 1_800;
    await assert.rejects(submit(), error => error instanceof ApiError && error.transportCode === "timeout");
    assert.equal(server.uploadStarts, 2);
  });

  test(`${protocol} 添加表情重发沿用原表情，重放删除时已不存在按成功`, async t => {
    const { server, http } = await fixture(t, secure);
    const add = messagePath("om_owner") + "/reactions";
    const socket = await warm(http, server);
    let before = server.requests.length;
    server.fault = req => req.path === add && req.socketId === socket ? { drop: "after" } : undefined;
    const response = await http.request<{ data: { reaction_id: string } }>("POST", add, { data: emoji });
    freshAttempt(server.requests.slice(before), socket);
    assert.equal(server.reactions.size, 1);

    server.fault = undefined;
    const remove = add + "/" + response.data.reaction_id;
    const removeSocket = await warm(http, server);
    before = server.requests.length;
    server.fault = req => req.path === remove && req.socketId === removeSocket ? { drop: "after" } : undefined;
    assert.deepEqual(await http.request("DELETE", remove), { code: 0 });
    freshAttempt(server.requests.slice(before), removeSocket);
    assert.equal(server.reactions.size, 0);
    await assert.rejects(http.request("DELETE", remove), (error: unknown) => error instanceof ApiError && error.code === 231011);
  });

  test(`${protocol} 加急、无 UUID 发送/回复和白名单外写请求不会重发`, async t => {
    const { server, http } = await fixture(t, secure);
    const urgent = messagePath("om_owner") + "/urgent_app";
    for (const [method, path, drop] of [
      ["PATCH", urgent, "after"], ["POST", messages, "before"],
      ["POST", messagePath("om_owner") + "/reply", "before"], ["POST", IM + "/unknown", "before"],
    ] as const) {
      const socket = await warm(http, server);
      const before = server.requests.length;
      server.fault = req => req.path === path && req.socketId === socket ? { drop } : undefined;
      await assert.rejects(http.request(method, path, { data: text }), failure("unknown"));
      const attempts = server.requests.slice(before);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].socketId, socket);
      server.fault = undefined;
    }
    assert.deepEqual(server.urgentCalls, ["om_owner"]);
  });

  test(`${protocol} 超时、限流、业务错误、已收到响应、停机和首次建连断开不触发重放`, async t => {
    const { server, http, stopping } = await fixture(t, secure, 120);
    for (const [fault, reason] of [
      [{ pause: 240 }, "unknown"], [{ status: 429 }, "rate-limited"], [{ code: 230099, status: 400 }, "unsupported"],
      [{ drop: "responding" }, "unsupported"], [{ drop: "information" }, "unknown"],
    ] satisfies [Fault, string][]) {
      const socket = await warm(http, server);
      const before = server.requests.length;
      server.fault = req => req.path === messages && req.socketId === socket ? fault : undefined;
      await assert.rejects(http.request("POST", messages, { data: wire("no-replay") }), failure(reason));
      const attempts = server.requests.slice(before);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].socketId, socket);
      server.fault = undefined;
    }

    const socket = await warm(http, server);
    let before = server.requests.length;
    server.fault = req => {
      if (req.path !== messages || req.socketId !== socket) return;
      stopping.abort();
      return { drop: "before" };
    };
    await assert.rejects(http.request("POST", messages, { data: wire("stop") }), failure("unknown"));
    assert.equal(server.requests.length, before + 1);

    const fresh = new AbortController();
    t.after(() => fresh.abort());
    server.http.maxRequestsPerSocket = 1;
    const separate = new FeishuHttp({ ...config, domain: server.url }, fresh.signal, 350);
    const oldSocket = await warm(separate, server);
    before = server.requests.length;
    server.fault = req => req.path === messages ? { drop: "before" } : undefined;
    await assert.rejects(separate.request("POST", messages, { data: wire("new-socket") }), failure("unknown"));
    const attempts = server.requests.slice(before);
    assert.equal(attempts.length, 1);
    assert.notEqual(attempts[0].socketId, oldSocket);
  });

  test(`${protocol} 原生 keep-alive 超时与取出空闲连接竞态，自动换新连接成功`, async t => {
    const closed = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const worker = new Worker(new URL("./fake-feishu/idle-worker.ts", import.meta.url), {
      workerData: { tls: credentials(secure), closed },
    });
    const lifetime = new AbortController();
    t.after(async () => { lifetime.abort(); await worker.terminate(); });
    const [domain] = await once(worker, "message") as [string];
    const http = new FeishuHttp({ ...config, domain }, lifetime.signal, 1_000);
    await http.request("GET", bot, { params: { warm: "1" } });
    await setImmediate();
    const idleExpired = new Int32Array(closed);
    assert.equal(Atomics.load(idleExpired, 0), 0);
    // Let the server's real idle timer fire while the client cannot process
    // the peer's close event. The next Axios dispatch starts in microtasks.
    assert.equal(Atomics.wait(idleExpired, 0, 0, 3_000), "ok");
    const seen = once(worker, "message");
    await http.request("POST", messages, { data: wire("idle-race"), params: { probe: "1" } });
    const [request] = await seen;
    assert.deepEqual(request, { connection: "close", warmSocket: false });
  });
}

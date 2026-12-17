import { fail as invariantFailure } from "node:assert/strict";
// Preloaded only for the no-network variant of the DSH integration tests.
let serial = 0;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.url !== "http://127.0.0.1:1/v1/chat/completions" || request.method !== "POST") {
    throw new Error("集成测试只允许调用假模型");
  }
  const id = ++serial;
  const raw = await request.text();
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const onMessage = (message: { fixtureModelId?: number; body?: string }) => {
    if (message.fixtureModelId !== id) return;
    if (message.body !== undefined) resolve(message.body);
    else reject(new Error("假模型拒绝了请求"));
  };
  const abort = () => reject(request.signal.reason);
  request.signal.throwIfAborted();
  process.on("message", onMessage);
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    (process.send ?? invariantFailure("Expected process.send")).bind(process)({ fixtureModelId: id, raw }, (error: Error | null) => { if (error) reject(error); });
    return new Response(await promise, { headers: { "Content-Type": "text/event-stream" } });
  } finally {
    process.off("message", onMessage);
    request.signal.removeEventListener("abort", abort);
  }
};

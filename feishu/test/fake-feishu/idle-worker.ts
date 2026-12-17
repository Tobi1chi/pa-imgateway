import { fail as invariantFailure } from "node:assert/strict";
import { parentPort, workerData } from "node:worker_threads";
import type { ServerOptions } from "node:https";
import { FakeFeishu } from "./server.ts";

const { tls, closed } = workerData as { tls?: ServerOptions; closed: SharedArrayBuffer };
const server = new FakeFeishu(tls);
const idleExpired = new Int32Array(closed);
server.http.keepAliveTimeout = 650;
server.http.keepAliveTimeoutBuffer = 0;
let warmSocket: unknown;
server.http.prependListener("request", (req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost");
  if (path.searchParams.has("warm")) {
    // Simulate a gateway that closes sooner than its advertised timeout.
    res.setHeader("Keep-Alive", "timeout=30");
    warmSocket = req.socket;
    req.socket.once("close", () => {
      Atomics.store(idleExpired, 0, 1);
      Atomics.notify(idleExpired, 0);
    });
  }
  if (path.searchParams.has("probe")) {
    (parentPort ?? invariantFailure("Expected parentPort")).postMessage({ connection: req.headers.connection, warmSocket: req.socket === warmSocket });
  }
});
await server.start();
(parentPort ?? invariantFailure("Expected parentPort")).postMessage(server.url);

import { setTimeout as sleep } from "node:timers/promises";
import { request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";

export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return sleep(ms, undefined, { signal });
}

export const MiB = 1024 * 1024;
export const DEFAULT_DOWNLOAD_BYTES = 100 * MiB;
export const DEFAULT_STALL_MS = 30_000;
const MAX_TIMEOUT = 2_147_483_647;

export class MediaTransfer {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly started = performance.now();
  private readonly stallMs: number;
  private deadline?: NodeJS.Timeout;
  private readonly expire = () => this.controller.abort(new DOMException("Media transfer timed out", "TimeoutError"));

  constructor(signal: AbortSignal, stallMs: number, bytes: number) {
    this.signal = AbortSignal.any([signal, this.controller.signal]);
    this.stallMs = Number.isFinite(stallMs) && stallMs > 0 ? Math.min(MAX_TIMEOUT, Math.ceil(stallMs)) : DEFAULT_STALL_MS;
    this.setExpectedBytes(bytes);
  }

  setExpectedBytes(bytes: number): void {
    this.close();
    // Allow a minute for setup plus ten seconds per MiB, even for slow links.
    const total = Math.max(this.stallMs, 60_000 + 10_000 * Math.ceil(bytes / MiB));
    this.deadline = setTimeout(this.expire, Math.min(MAX_TIMEOUT, Math.max(0, total - (performance.now() - this.started))));
    this.deadline.unref();
  }

  close(): void {
    clearTimeout(this.deadline);
  }

  readonly transport = {
    request: (options: RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest => {
      const send = options.protocol === "https:" ? httpsRequest : httpRequest;
      const request = send(options, callback);
      // Keep a deadline during DNS/connect. Once connected the Node socket
      // detects inactivity, including native writes whose queue has stopped draining.
      const connecting = setTimeout(this.expire, this.stallMs);
      connecting.unref();
      request.once("socket", socket => {
        const watch = () => {
          if (request.destroyed) return;
          clearTimeout(connecting);
          socket.on("timeout", this.expire);
          socket.setTimeout(this.stallMs);
        };
        // Axios resets the timeout to zero when it sets up the request.
        queueMicrotask(() => {
          if (request.destroyed) return;
          if (socket.connecting) socket.once("connect", watch);
          else watch();
        });
        request.once("close", () => {
          socket.off("connect", watch);
          socket.off("timeout", this.expire);
        });
      });
      request.once("close", () => clearTimeout(connecting));
      return request;
    },
  };
}

export class Limiter {
  private readonly interval: number;
  private next = 0;

  constructor(qps: number) {
    this.interval = 1_000 / qps;
  }

  get retention(): number {
    return Math.ceil(this.interval) + 1;
  }

  async wait(signal: AbortSignal, shared?: Limiter): Promise<void> {
    for (;;) {
      const remaining = Math.max(this.next, shared?.next ?? 0) - performance.now();
      if (remaining <= 0) break;
      await delay(remaining, signal);
    }
    signal.throwIfAborted();
    const now = performance.now();
    this.next = now + this.interval;
    if (shared) shared.next = now + shared.interval;
  }
}

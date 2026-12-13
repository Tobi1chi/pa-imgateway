import { basename } from "node:path";
import { setTimeout } from "node:timers/promises";

export interface Conversation {
  key: string;
  chat_id: number;
  message_thread_id?: number;
}

export function conversation(value: string): Conversation | undefined {
  const match = /^(-?[1-9]\d*)(?::([1-9]\d*))?$/.exec(value);
  if (!match) return;
  const chat_id = Number(match[1]);
  const message_thread_id = match[2] ? Number(match[2]) : undefined;
  if (!Number.isSafeInteger(chat_id) || (message_thread_id !== undefined && !Number.isSafeInteger(message_thread_id))) return;
  return { key: value, chat_id, ...(message_thread_id === undefined ? {} : { message_thread_id }) };
}

export function numericMessageId(value: string | undefined): number | undefined {
  if (!value || !/^[1-9]\d*$/.test(value)) return;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

export function safeFilename(name: string, fallback: string): string {
  const leaf = basename(name.replace(/\\/g, "/")).replace(/[\p{Cc}\p{Cf}";]/gu, "_").trim();
  if (!leaf || /^\.+$/.test(leaf)) return fallback;
  const extension = /\.[a-z0-9]{1,12}$/i.exec(leaf)?.[0] ?? "";
  const base = leaf.slice(0, leaf.length - extension.length);
  let result = "";
  let bytes = 0;
  for (const character of base) {
    bytes += Buffer.byteLength(character);
    if (bytes > 180) break;
    result += character;
  }
  return result + extension;
}

export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return setTimeout(ms, undefined, { signal });
}

export function backoff(attempt: number, base: number, max: number) {
  return Math.min(max, Math.ceil(base * 2 ** Math.min(attempt, 30) * (0.75 + Math.random() * 0.5)));
}

export function abortable<T>(value: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    value.then(
      result => { signal.removeEventListener("abort", abort); resolve(result); },
      error => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}

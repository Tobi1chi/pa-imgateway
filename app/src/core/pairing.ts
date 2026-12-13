import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Store } from "./store.ts";

/** No 0/O, 1/I: codes are typed by hand when the camera is not an option. */
export const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const CODE_LENGTH = 8;

export function newCode(length = CODE_LENGTH): string {
  return Array.from({ length }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
}

export function normalizeCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s-]/g, "");
}

/** 32 random bytes, base64url. Only the SHA-256 hash is stored. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createPairCode(store: Store, now: number, ttlMs: number): { code: string; expiresAt: number } {
  let code: string;
  do code = newCode(); while (store.hasPair(code));
  store.addPair(code, now, ttlMs);
  return { code, expiresAt: now + ttlMs };
}

export function pairUrl(host: string, code: string): string {
  return `pa-app://pair?host=${encodeURIComponent(host.replace(/\/+$/, ""))}&code=${encodeURIComponent(code)}`;
}

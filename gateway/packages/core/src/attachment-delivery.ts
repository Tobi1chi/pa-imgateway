import { fail as invariantFailure } from "node:assert/strict";
import { accessSync, constants, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Attachment } from "./types.ts";

export interface AttachmentChoice { kept: number[]; missing: number[] }
export interface AttachmentDelivery {
  waitUntil?: number;
  rejected?: string[];
  locked?: AttachmentChoice;
}

export function totalAttachmentBytes(attachments: Attachment[]): number {
  let bytes = 0;
  for (const { path } of attachments) {
    try {
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat?.isFile()) bytes += stat.size;
    } catch { /* Count unstatable attachments as zero. */ }
  }
  return bytes;
}

export function inspectAttachments(attachments: Attachment[]) {
  const files: Array<{ index: number; bytes: number }> = [];
  const missing: number[] = [];
  for (const [index, attachment] of attachments.entries()) {
    try {
      accessSync(attachment.path, constants.R_OK);
      const stat = statSync(attachment.path);
      if (stat.isFile()) {
        files.push({ index, bytes: stat.size });
        continue;
      }
    } catch { /* Sending the remaining content is still possible. */ }
    missing.push(index);
  }
  return { files, missing };
}

export function variants(files: ReturnType<typeof inspectAttachments>["files"]): number[][] {
  const indices = files.map(file => file.index);
  const bySize = [...files].sort((a, b) => a.bytes - b.bytes || a.index - b.index).map(file => file.index);
  const choices = new Map<string, number[]>();
  const add = (candidate: number[]) => {
    candidate.sort((a, b) => a - b);
    choices.set(candidate.join(","), candidate);
  };
  add(indices);
  if (files.length <= 6) {
    for (let mask = (1 << files.length) - 2; mask > 0; mask--) {
      add(bySize.filter((_, i) => mask & (1 << i)));
    }
  } else {
    // A platform rejection does not identify a file. Try one-file omissions, smaller
    // batches and individual files without enumerating the power set of a large upload.
    for (const index of [...bySize].reverse()) add(indices.filter(i => i !== index));
    for (let size = bySize.length - 2; size >= 1; size--) add(bySize.slice(0, size));
    for (const index of bySize) add([index]);
  }
  add([]);
  const bytes = new Map(files.map(file => [file.index, file.bytes]));
  const size = (choice: number[]) => choice.reduce((sum, index) => sum + (bytes.get(index) ?? invariantFailure("Expected bytes.get")), 0);
  return [...choices.values()].sort((a, b) => b.length - a.length || size(a) - size(b));
}

export function attachmentPayload(key: string, text: string, files: Attachment[], choice: AttachmentChoice) {
  if (choice.kept.length === files.length) return { key, text, attachments: files };
  const missing = new Set(choice.missing);
  const kept = new Set(choice.kept);
  const unavailable: string[] = [];
  const skipped: string[] = [];
  for (const [index, file] of files.entries()) {
    if (kept.has(index)) continue;
    const name = file.name ?? file.path.split(/[\\/]/).at(-1) ?? "附件";
    if (missing.has(index)) unavailable.push(name);
    else skipped.push(`${name}（本机路径：${resolve(file.path)}）`);
  }
  const paragraphs = [text];
  if (unavailable.length) paragraphs.push(`我没能读取这些附件：${unavailable.join("、")}。`);
  if (skipped.length) paragraphs.push(`这些附件没能通过聊天通道发出：${skipped.join("、")}。`);
  return {
    key: `${key}:attachments:${choice.kept.join(".") || "none"}`,
    text: paragraphs.filter(Boolean).join("\n\n"),
    attachments: choice.kept.map(index => files[index]),
  };
}

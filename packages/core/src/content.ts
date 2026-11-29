import type { Attachment, TextPart, Transcriber } from "./types.ts";

export interface ContentDeps<Image> {
  saveImage?(attachment: Attachment): Promise<Image | undefined>;
}

export async function toContentParts<Image = never>(
  attachments: readonly Attachment[], deps: ContentDeps<Image> = {},
): Promise<Array<TextPart | Image>> {
  const parts: Array<TextPart | Image> = [];
  for (const a of attachments) {
    if (a.kind === "image") {
      let image: Image | undefined;
      try { image = await deps.saveImage?.(a); } catch { /* 路径仍可交给模型。 */ }
      parts.push(image ?? { type: "text", text: `（图片，文件在 ${a.path}）` });
    } else if (a.kind === "voice") {
      parts.push({
        type: "text",
        text: a.transcript ? `（语音转写）${a.transcript}` : `（一段语音，还没法转写，文件在 ${a.path}）`,
      });
    } else {
      parts.push({ type: "text", text: `（文件 ${a.name ?? a.path.split(/[\\/]/).at(-1)}，${a.mime}，路径 ${a.path}）` });
    }
  }
  return parts;
}

export function fakeTranscriber(text?: string): Transcriber {
  return { async transcribe() { return text; } };
}

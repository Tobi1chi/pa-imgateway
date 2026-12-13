import { createServer } from "node:http";

interface WireMessage {
  role: string;
  content?: string | { type: string; text?: string; image_url?: { url: string } }[];
}

export const wireText = (message: WireMessage | undefined): string =>
  typeof message?.content === "string" ? message.content : message?.content?.map(block => block.text ?? "").join("") ?? "";

// Adapted from the host integration fixture (MIT). The loopback server only
// serves the OpenAI-compatible streaming response consumed by real DSH.
export function fakeModel() {
  const requests: WireMessage[][] = [];
  let serial = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const buffers: Buffer[] = [];
    for await (const bytes of request) buffers.push(bytes);
    const body = JSON.parse(Buffer.concat(buffers).toString("utf8")) as { messages: WireMessage[]; model: string };
    requests.push(body.messages);
    const userIndex = body.messages.findLastIndex(m => m.role === "user" && !wireText(m).startsWith("<system-reminder>"));
    const user = body.messages[userIndex];
    const prompt = wireText(user);
    const image = Array.isArray(user?.content) && user.content.some(block => block.type === "image_url");
    const results = body.messages.slice(userIndex + 1).filter(m => m.role === "tool").length;
    const asking = prompt.startsWith("ask-");
    const approval = asking && results === 0;
    const reply = !approval && results === (asking ? 1 : 0);
    const remembered = body.messages.some(m => m.role === "user" && wireText(m) === "请记住蓝色星星");
    const id = `chatcmpl-fixture-${++serial}`;
    const chunk = (delta: object, finish_reason: string | null = null) => {
      response.write(`data: ${JSON.stringify({
        id, model: body.model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    chunk({ role: "assistant" });
    const call = (name: string, args: object) => chunk({ tool_calls: [{ index: 0, id: `call_${serial}`, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] });
    if (approval) call("fixture_send", { recipient: "测试收件人" });
    else if (reply) {
      call("im_send", { text: image ? "看到了图片"
        : prompt === "还记得什么" ? remembered ? "记得蓝色星星" : "没有看到之前的记录"
          : asking ? `审批轮结束 ${prompt}` : `收到 ${prompt}` });
    } else chunk({ content: "正文留在网页" });
    chunk({}, approval || reply ? "tool_calls" : "stop");
    response.end("data: [DONE]\n\n");
  });
  return { server, requests };
}

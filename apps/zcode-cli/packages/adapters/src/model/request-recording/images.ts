const INLINE_IMAGE = /^data:image\/[\w.+-]+(?:;[^;,]+)*;base64,/iu;
const IMAGE_MARKER = /"(?:image|image_url|input_image)"/u;

interface ImageMetrics {
  imageCount: number;
  imageBytes: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 只看三种已知协议的消息部件，不把工具 schema 或文本里出现的图片标记计入。 */
export function measureRequestImages(body: string): ImageMetrics | undefined {
  const totals = { imageCount: 0, imageBytes: 0 };
  if (!IMAGE_MARKER.test(body)) return totals;
  let root: Record<string, unknown> | undefined;
  try {
    root = record(JSON.parse(body));
  } catch {
    return undefined;
  }
  if (!root) return undefined;
  for (const messages of [root.messages, root.input]) {
    if (!Array.isArray(messages)) continue;
    for (const item of messages) {
      const message = record(item);
      if (!message) continue;
      measureBlock(message, totals);
      // Responses 工具图片在 function_call_output.output，而不是普通消息的 content。
      if ((message.type === "function_call_output" || message.type === "custom_tool_call_output") &&
          Array.isArray(message.output)) {
        for (const child of message.output) {
          const part = record(child);
          if (part) measureBlock(part, totals);
        }
      }
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        const part = record(block);
        if (!part) continue;
        measureBlock(part, totals);
        if (part.type === "tool_result" && Array.isArray(part.content)) {
          for (const nested of part.content) {
            const child = record(nested);
            if (child) measureBlock(child, totals);
          }
        }
      }
    }
  }
  return totals;
}

function measureBlock(block: Record<string, unknown>, totals: ImageMetrics): void {
  const source = record(block.source);
  const location = record(block.image_url)?.url ?? block.image_url;
  if (block.type !== "image" && block.type !== "image_url" && block.type !== "input_image") return;
  totals.imageCount++;
  if (block.type === "image" && source?.type === "base64" && typeof source.data === "string") {
    totals.imageBytes += Buffer.byteLength(source.data, "utf8");
    return;
  }
  if (typeof location !== "string") return;
  const prefix = INLINE_IMAGE.exec(location)?.[0];
  if (prefix) totals.imageBytes += Buffer.byteLength(location.slice(prefix.length), "utf8");
}

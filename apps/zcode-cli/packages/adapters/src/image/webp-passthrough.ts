import {
  createImageProcessorError,
  type ImagePrepareForModelRequest,
  type ImagePrepareForModelResult,
} from "@zcode/contracts";
import { createImageBudget, fitsImageBudget } from "./image-budget.js";

export function prepareWebpPassthrough(
  input: Buffer,
  request: ImagePrepareForModelRequest,
): ImagePrepareForModelResult {
  const budget = createImageBudget(request);
  if (!fitsImageBudget(input, budget)) {
    throw createImageProcessorError({
      code: "unsupported",
      message:
        "WebP image exceeds the model image budget and the current image adapter cannot transcode WebP",
    });
  }
  const dimensions = readWebpDimensions(input);
  return {
    ...dimensions,
    data: input,
    mediaType: "image/webp",
    originalSizeBytes: input.byteLength,
    resized: false,
    compressed: false,
    strategy: "original",
    transformedSizeBytes: input.byteLength,
  };
}

/** WebP 不转码，只读 RIFF/VP8 帧头，让请求侧也能检查最长边。 */
function readWebpDimensions(buffer: Buffer): { width: number; height: number } | undefined {
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const size = buffer.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (size > buffer.length - data) return;
    switch (buffer.toString("ascii", offset, offset + 4)) {
      case "VP8X":
        if (size >= 10) return { width: buffer.readUIntLE(data + 4, 3) + 1, height: buffer.readUIntLE(data + 7, 3) + 1 };
        break;
      case "VP8L":
        if (size >= 5 && buffer[data] === 0x2f) {
          const bits = buffer.readUInt32LE(data + 1);
          return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
        }
        break;
      case "VP8 ":
        if (size >= 10 && buffer.readUIntBE(data + 3, 3) === 0x9d012a) {
          return { width: buffer.readUInt16LE(data + 6) & 0x3fff, height: buffer.readUInt16LE(data + 8) & 0x3fff };
        }
    }
    offset = data + size + (size & 1);
  }
}

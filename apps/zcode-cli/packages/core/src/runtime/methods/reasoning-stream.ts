import type {
  ModelEvent,
  ModelReasoningContentBlock,
  ModelResult,
  ModelToolCall,
} from "@zcode/contracts";
import type { ModelTextContentBlock } from "../deps.js";
import { normalizeStreamError } from "../helpers/model-errors.js";

/** 后台辅助任务只消费完整结果，不对主会话推送 delta 或调度中间工具参数。 */
export async function collectAuxiliaryModelStream(
  stream: AsyncIterable<ModelEvent>,
  abortSignal?: AbortSignal,
): Promise<ModelResult> {
  let text = "";
  let finish: Extract<ModelEvent, { type: "finish" }> | undefined;
  const reasoning: ModelReasoningContentBlock[] = [];
  const reasoningById = new Map<string, ModelReasoningContentBlock>();
  const reasoningBlocks = { reasoning, reasoningById, allocateBlockIndex: () => reasoning.length };
  const toolCalls: ModelToolCall[] = [];

  abortSignal?.throwIfAborted();
  for await (const event of stream) {
    abortSignal?.throwIfAborted();
    switch (event.type) {
      case "text_delta":
        text += event.text;
        break;
      case "reasoning_start":
      case "reasoning_delta": {
        const block = getOrCreateReasoningBlock({ ...reasoningBlocks, id: event.id });
        if (event.type === "reasoning_delta") block.text += event.text;
        if (event.providerMetadata) block.providerOptions = event.providerMetadata;
        break;
      }
      case "reasoning_end": {
        const block = reasoningById.get(event.id);
        if (block && event.providerMetadata) block.providerOptions = event.providerMetadata;
        reasoningById.delete(event.id);
        break;
      }
      case "tool_call":
        toolCalls.push(event.toolCall);
        break;
      case "finish":
        finish = event;
        break;
      case "error":
        throw normalizeStreamError(event.error);
    }
  }
  abortSignal?.throwIfAborted();
  // 断流也可能已经收到合法标题 JSON 或完整工具参数；没有完成事件不能应用这些结果。
  if (!finish) throw new Error("Auxiliary model stream ended without a finish event");
  if (finish.finishReason === "error") throw new Error("Auxiliary model stream failed");

  return {
    finishReason: finish.finishReason,
    providerMetadata: finish.providerMetadata,
    reasoning: reasoning.length ? reasoning : undefined,
    signedReasoningReset: finish.signedReasoningReset,
    text,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    usage: finish.usage,
  };
}

const DEFAULT_REASONING_STREAM_ID = "__zcode_default_reasoning__";
const DEFAULT_TEXT_STREAM_ID = "__zcode_default_text__";

export function getOrCreateReasoningBlock(input: {
  id?: string;
  providerMetadata?: Record<string, unknown>;
  reasoning: ModelReasoningContentBlock[];
  reasoningById: Map<string, ModelReasoningContentBlock>;
  allocateBlockIndex: () => number;
}): ModelReasoningContentBlock {
  const id = input.id ?? DEFAULT_REASONING_STREAM_ID;
  const existing = input.reasoningById.get(id);
  if (existing) {
    return existing;
  }

  // Anthropic-compatible providers can emit thinking deltas without a
  // distinct start event. Preserve the block so later tool_result requests can
  // replay assistant thinking alongside tool_use.
  const block: ModelReasoningContentBlock = {
    type: "reasoning",
    text: "",
    providerOptions: input.providerMetadata,
    blockIndex: input.allocateBlockIndex(),
  };
  input.reasoningById.set(id, block);
  input.reasoning.push(block);
  return block;
}

/**
 * 文字块按到达顺序编号（docs/design/v2/model/assistant-block-order.md）。
 * openai-compatible 在工具调用之后不关闭文字块，后续文字复用同一个 id（`txt-0`）；
 * 因此同一 id 的块之后已经分配过其他块时，新开一个块，保持流顺序。
 * 返回 `created`，调用方据此给没有 text_start 的新块补发 text_start，让 live 界面分行。
 */
export function getOrCreateTextBlock(input: {
  id?: string;
  textBlocks: ModelTextContentBlock[];
  textById: Map<string, ModelTextContentBlock>;
  allocateBlockIndex: () => number;
  lastAllocatedBlockIndex: () => number | undefined;
}): { block: ModelTextContentBlock; created: boolean } {
  const id = input.id ?? DEFAULT_TEXT_STREAM_ID;
  const existing = input.textById.get(id);
  if (existing && existing.blockIndex === input.lastAllocatedBlockIndex()) {
    return { block: existing, created: false };
  }
  return { block: createTextBlock({ ...input, id }), created: true };
}

export function createTextBlock(input: {
  id?: string;
  textBlocks: ModelTextContentBlock[];
  textById: Map<string, ModelTextContentBlock>;
  allocateBlockIndex: () => number;
}): ModelTextContentBlock {
  const block: ModelTextContentBlock = {
    type: "text",
    text: "",
    blockIndex: input.allocateBlockIndex(),
  };
  input.textById.set(input.id ?? DEFAULT_TEXT_STREAM_ID, block);
  input.textBlocks.push(block);
  return block;
}

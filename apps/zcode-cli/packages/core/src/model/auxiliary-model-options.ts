import type {
  Model,
  ModelEvent,
  ModelOptions,
  ModelReasoningContentBlock,
  ModelRequest,
  ModelResult,
  ModelToolCall,
} from "@zcode/contracts";
import { normalizeStreamError } from "../runtime/helpers/model-errors.js";

const AUXILIARY_MAX_OUTPUT_TOKENS = 5_000;

/**
 * 辅助调用统一使用公开档位的最低项，并限制输出预算；档位顺序来自 Model Config，
 * 不能再按 disabled/off 等名字推断协议行为。
 */
export function auxiliaryModelOptions(
  model: Model,
  preferredReasoningLevel?: string,
): Required<ModelOptions> {
  return {
    reasoningLevel: preferredReasoningLevel ?? model.optionSpecs.reasoningLevel.values[0]!,
    maxOutputTokens: Math.min(AUXILIARY_MAX_OUTPUT_TOKENS, model.optionSpecs.maxOutputTokens.max),
  };
}

const DEFAULT_REASONING_ID = "__zcode_default_reasoning__";

/** 后台辅助任务只消费完整结果，不对主会话推送 delta 或调度中间工具参数。 */
export async function runAuxiliaryModelRequest(
  model: Model,
  request: ModelRequest,
): Promise<ModelResult> {
  const { abortSignal } = request;
  let text = "";
  let finish: Extract<ModelEvent, { type: "finish" }> | undefined;
  const reasoning: ModelReasoningContentBlock[] = [];
  const reasoningById = new Map<string, ModelReasoningContentBlock>();
  const reasoningBlocks = { reasoning, reasoningById, allocateBlockIndex: () => reasoning.length };
  const toolCalls: ModelToolCall[] = [];

  abortSignal?.throwIfAborted();
  for await (const event of model.streamText(request)) {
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
  if (!finish.finishReason || ["error", "other", "unknown"].includes(finish.finishReason)) {
    throw new Error("Auxiliary model stream ended without a valid completion");
  }

  return {
    finishReason: finish.finishReason,
    providerMetadata: finish.providerMetadata,
    reasoning: reasoning.length ? reasoning : undefined,
    signedReasoningReset: finish.signedReasoningReset,
    text: finish.structuredOutputText ?? text,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    usage: finish.usage,
  };
}

export function getOrCreateReasoningBlock(input: {
  id?: string;
  providerMetadata?: Record<string, unknown>;
  reasoning: ModelReasoningContentBlock[];
  reasoningById: Map<string, ModelReasoningContentBlock>;
  allocateBlockIndex: () => number;
}): ModelReasoningContentBlock {
  const id = input.id ?? DEFAULT_REASONING_ID;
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

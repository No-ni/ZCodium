import { runWithModelInvocationContext } from "../deps.js";
import type {
  Logger,
  Model,
  ModelInvocationContext,
  ModelStreamEvent,
  ModelTextContentBlock,
  ModelToolCall,
  ModelUsage,
  TraceContext,
} from "../deps.js";
import { markMediaPolicySettled, normalizeModelToolCallsForRuntime } from "../helpers/index.js";
import type { RuntimeModelTextResult } from "../types.js";

type CompactSummaryModelRequest = {
  toolSearchEnabled?: boolean;
  abortSignal?: AbortSignal;
  maxOutputTokens?: number;
  messages: Parameters<Model["streamText"]>[0]["messages"];
  modelCall?: ModelInvocationContext["modelCall"];
  metadata?: ModelInvocationContext["metadata"];
  preserveProviderStreamBoundaries?: boolean;
  statusSink?: ModelInvocationContext["statusSink"];
  tools?: Parameters<Model["streamText"]>[0]["tools"];
  traceContext: TraceContext;
  refreshRuntimeHeadersBeforeAttempt?: ModelInvocationContext["refreshRuntimeHeadersBeforeAttempt"];
};

interface CompactSummaryFinish {
  finishReason: string;
  providerMetadata?: Record<string, unknown>;
  usage: ModelUsage;
}

interface CompactSummaryStreamState {
  committedText: string;
  /** 每个到达 text_end 的文本块，供摘要选块；committedText 是它们的直接拼接。 */
  committedTextBlocks: ModelTextContentBlock[];
  committedContentBlock: boolean;
  currentTextBlockId?: string;
  finish?: CompactSummaryFinish;
  pendingTextById: Map<string | undefined, string>;
  providerContentBlockTypes: Map<number, string>;
  providerMessageProtocolObserved: boolean;
  providerResponseStarted: boolean;
  providerStopReasonPresent: boolean;
  toolCallIds: Set<string>;
  toolCalls: ModelToolCall[];
}

interface RunCompactSummaryModelRequestInput {
  logger?: Logger;
  model: Model;
  request: CompactSummaryModelRequest;
}

export async function runCompactSummaryModelRequest(
  input: RunCompactSummaryModelRequestInput,
): Promise<RuntimeModelTextResult> {
  const state = createCompactSummaryStreamState();
  const streamingLogicalCallId = crypto.randomUUID();
  const streamingRequest: CompactSummaryModelRequest = {
    ...input.request,
    modelCall: {
      ...input.request.modelCall,
      callCause: input.request.modelCall?.callCause ?? "initial",
      logicalCallId: streamingLogicalCallId,
    },
  };

  input.request.abortSignal?.throwIfAborted();
  for await (const event of compactModelStream(input, streamingRequest)) {
    input.request.abortSignal?.throwIfAborted();
    applyCompactSummaryStreamEvent(state, event, input);
  }

  input.request.abortSignal?.throwIfAborted();
  if (!state.finish) {
    throw new Error("Compact summary stream ended before finish");
  }
  if (
    (state.providerMessageProtocolObserved && !state.providerResponseStarted) ||
    (!state.committedContentBlock && !hasCompactSummaryStopReason(state))
  ) {
    // AI SDK 会为空 SSE 合成 finish(other)，也会吞掉 message_delta 的真实 stop reason；
    // 只有观察到 response start，且 block stop / truthy stop reason 至少一个成立时才接受该流。
    throw new Error("Compact summary stream ended without a complete provider response");
  }

  return compactSummaryStreamResult(state, state.finish);
}

function applyCompactSummaryStreamEvent(
  state: CompactSummaryStreamState,
  event: ModelStreamEvent,
  input: RunCompactSummaryModelRequestInput,
): void {
  switch (event.type) {
    case "start":
    case "reasoning_start":
    case "tool_input_start":
      return;

    case "compact_stream_boundary":
      applyCompactProviderBoundary(state, event);
      return;

    case "text_start":
      state.currentTextBlockId = event.id;
      state.pendingTextById.set(event.id, "");
      return;

    case "tool_input_end":
      commitNormalizedContentBlock(state);
      return;

    case "text_delta": {
      const textBlockId = event.id ?? state.currentTextBlockId;
      state.pendingTextById.set(
        textBlockId,
        (state.pendingTextById.get(textBlockId) ?? "") + event.text,
      );
      return;
    }

    case "text_end": {
      const text =
        state.pendingTextById.get(event.id) ?? state.pendingTextById.get(undefined) ?? "";
      state.committedText += text;
      state.committedTextBlocks.push({ type: "text", text });
      state.pendingTextById.delete(event.id);
      state.pendingTextById.delete(undefined);
      if (state.currentTextBlockId === event.id) {
        state.currentTextBlockId = undefined;
      }
      commitNormalizedContentBlock(state);
      return;
    }

    case "reasoning_delta":
      return;

    case "reasoning_end":
      commitNormalizedContentBlock(state);
      return;

    case "tool_input_delta":
      return;

    case "tool_call": {
      // tool call 只负责 deny 所需的 payload 聚合；raw message-block provider
      // 是否已提交由 compact_stream_boundary 决定，不能把 SDK 合成的 tool call 当成 commit。
      commitNormalizedContentBlock(state);
      const [toolCall] =
        normalizeModelToolCallsForRuntime([event.toolCall], {
          logger: input.logger,
          model: modelSelection(input.model),
          source: "compactStreamText",
          traceContext: input.request.traceContext,
        }) ?? [];
      if (!toolCall || state.toolCallIds.has(toolCall.id)) return;
      state.toolCallIds.add(toolCall.id);
      state.toolCalls.push(toolCall);
      return;
    }

    case "finish":
      // finish 只描述请求结果，不等价于 content_block_stop；clean EOF
      // 会正常返回，但 finish 后若 iterator tail error，整次摘要失败。
      state.finish = {
        finishReason: event.finishReason,
        providerMetadata: event.providerMetadata,
        usage: event.usage,
      };
      return;

    case "error":
      throw event.error;
  }
}

function applyCompactProviderBoundary(
  state: CompactSummaryStreamState,
  event: Extract<ModelStreamEvent, { type: "compact_stream_boundary" }>,
): void {
  if (event.boundary === "inferred_content_block_stop") {
    commitNormalizedContentBlock(state);
    return;
  }

  if (!state.providerMessageProtocolObserved) {
    // raw provenance 一旦出现便接管 commit 判定；normalized end 不能继续充当提交证明。
    state.committedContentBlock = false;
  }
  state.providerMessageProtocolObserved = true;

  switch (event.boundary) {
    case "provider_stop_reason":
      state.providerStopReasonPresent = event.present;
      return;

    case "provider_response_start":
      state.providerResponseStarted = true;
      return;

    case "provider_content_block_start":
      if (event.index === null || event.blockType === null) {
        throw new Error("Invalid compact provider content block start");
      }
      state.providerContentBlockTypes.set(event.index, event.blockType);
      return;

    case "provider_content_block_delta": {
      const blockType =
        event.index === null ? undefined : state.providerContentBlockTypes.get(event.index);
      if (
        blockType === undefined ||
        !isProviderContentBlockDeltaCompatible(blockType, event.deltaType)
      ) {
        throw new Error("Invalid compact provider content block delta");
      }
      return;
    }

    case "provider_content_block_stop":
      if (
        !state.providerResponseStarted ||
        event.index === null ||
        !state.providerContentBlockTypes.has(event.index)
      ) {
        // content_block_stop 必须先有 message_start 和同 index block start；orphan stop
        // 立即失败；统一 IteratorClose 会释放 provider reader，禁止把不完整摘要作为成功结果。
        throw new Error("Invalid compact provider content block stop");
      }
      state.committedContentBlock = true;
      return;
  }
}

function compactModelStream(
  input: RunCompactSummaryModelRequestInput,
  request: CompactSummaryModelRequest,
): AsyncIterable<ModelStreamEvent> {
  // compact 在 compact-active 里已做显式辅助投影（其事件记录投影后消息是既有行为），
  // 这里只打标记让句柄层投影网放行，避免重复投影。
  return runWithModelInvocationContext(
    markMediaPolicySettled(invocationContext(request), request.messages),
    () => input.model.streamText(cleanRequest(request)),
  );
}

function cleanRequest(request: CompactSummaryModelRequest) {
  return {
    messages: request.messages,
    tools: request.tools,
    toolSearchEnabled: request.toolSearchEnabled,
    abortSignal: request.abortSignal,
    ...(request.maxOutputTokens !== undefined
      ? { options: { maxOutputTokens: request.maxOutputTokens } }
      : {}),
  };
}

function invocationContext(request: CompactSummaryModelRequest) {
  return {
    metadata: request.metadata,
    modelCall: request.modelCall,
    statusSink: request.statusSink,
    traceContext: request.traceContext,
    preserveProviderStreamBoundaries: request.preserveProviderStreamBoundaries,
    refreshRuntimeHeadersBeforeAttempt: request.refreshRuntimeHeadersBeforeAttempt,
  };
}

function compactSummaryStreamResult(
  state: CompactSummaryStreamState,
  finish: CompactSummaryFinish,
): RuntimeModelTextResult {
  return {
    finishReason: finish.finishReason,
    providerMetadata: finish.providerMetadata,
    text: state.committedText,
    textBlocks: state.committedTextBlocks,
    toolCalls: state.toolCalls.length > 0 ? state.toolCalls : undefined,
    usage: finish.usage,
  };
}

function modelSelection(model: Model) {
  return { providerId: model.providerId, modelId: model.modelId };
}

function commitNormalizedContentBlock(state: CompactSummaryStreamState): void {
  // 无 raw message-block provenance 的 provider 继续使用 AI SDK normalized end 推断；
  // 一旦观察到该 provenance，只有 provider content_block_stop 可以固化 commit。
  if (!state.providerMessageProtocolObserved) {
    state.committedContentBlock = true;
  }
}

function hasCompactSummaryStopReason(state: CompactSummaryStreamState): boolean {
  if (state.providerMessageProtocolObserved) {
    return state.providerStopReasonPresent;
  }
  const rawFinishReason = state.finish?.providerMetadata?.rawFinishReason;
  if (typeof rawFinishReason === "string" && rawFinishReason.trim().length > 0) {
    return true;
  }
  const finishReason = state.finish?.finishReason.trim().toLowerCase();
  return finishReason !== undefined && finishReason.length > 0 && finishReason !== "other";
}

function isProviderContentBlockDeltaCompatible(
  blockType: string,
  deltaType: string | null,
): boolean {
  switch (deltaType) {
    case "text_delta":
      return blockType === "text";
    case "input_json_delta":
      return blockType === "tool_use" || blockType === "server_tool_use";
    case "signature_delta":
      return blockType === "thinking";
    case "thinking_delta":
      return blockType === "thinking" || blockType === "redacted_thinking";
    case "citations_delta":
    default:
      // citations 及未知/未来 delta 只要求 block 已存在，不参与正文聚合。
      return true;
  }
}

function createCompactSummaryStreamState(): CompactSummaryStreamState {
  return {
    committedText: "",
    committedTextBlocks: [],
    committedContentBlock: false,
    pendingTextById: new Map(),
    providerContentBlockTypes: new Map(),
    providerMessageProtocolObserved: false,
    providerResponseStarted: false,
    providerStopReasonPresent: false,
    toolCallIds: new Set(),
    toolCalls: [],
  };
}

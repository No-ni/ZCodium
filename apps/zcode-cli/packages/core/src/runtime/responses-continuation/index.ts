import { createHash } from "node:crypto";
import type { ModelInputMessage, ModelToolCall } from "@zcode/contracts";
import type { ExecuteResponsesRequest } from "./contract.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RunModelTextRequestOptions, RuntimeModelTextResult } from "../types.js";

interface Anchor {
  scope: string;
  responseId: string;
  prefix: string;
  prefixLength: number;
  assistant: string;
}

interface SessionState {
  anchor?: Anchor;
}

const sessions = new WeakMap<AgentRuntimeInternal, SessionState>();

export async function runWithResponsesContinuation(
  owner: AgentRuntimeInternal,
  options: RunModelTextRequestOptions,
  run: ExecuteResponsesRequest,
): Promise<RuntimeModelTextResult> {
  const previous = sessions.get(owner)?.anchor;
  const scope = options.model.requestCapabilities?.responsesContinuationScope;
  if (!scope) {
    sessions.delete(owner);
    return run(options);
  }
  const activeScope = scope;
  // 取出即作废；失败和已取消的请求不能留下旧响应供下一次增量误用。
  const state: SessionState = {};
  sessions.set(owner, state);
  const continuationStart = previous?.scope === scope && !options.streamRecovery
    ? findContinuationStart(previous, options.messages)
    : undefined;
  const prefix = fingerprintMessages(options.messages, options.messages.length);

  async function execute(from?: number, isFallback?: boolean): Promise<RuntimeModelTextResult> {
    let responseId: unknown;
    let previousRejected = false;
    let result: RuntimeModelTextResult;
    try {
      result = await run(from === undefined ? options : increment(options, from), {
        scope: activeScope,
        previousResponseId: from === undefined ? undefined : previous?.responseId,
        isFallback,
        onResponseId: (id) => { responseId = id; },
        onRejected: () => { previousRejected = true; },
      });
    } catch (error) {
      // 只在 adapter 看到明确的响应 ID 拒绝后补发，原始超时或部分流不属于此恢复语义。
      if (from !== undefined && previousRejected && responseId === undefined &&
          !options.abortSignal?.aborted && sessions.get(owner) === state) {
        return execute(undefined, true);
      }
      throw error;
    }
    if (sessions.get(owner) === state && !options.abortSignal?.aborted &&
        !options.streamRecovery && !result.providerToolRounds?.length &&
        (result.finishReason === "stop" || result.finishReason === "tool-calls") &&
        typeof responseId === "string" && responseId !== previous?.responseId && /^resp_[a-zA-Z0-9_-]{1,250}$/u.test(responseId) &&
        (result.text.length > 0 || result.toolCalls?.length)) {
      state.anchor = {
        scope: activeScope, responseId, prefix, prefixLength: options.messages.length,
        assistant: fingerprintAssistant(result.text, result.toolCalls),
      };
    }
    return result;
  }
  return execute(continuationStart);
}

function findContinuationStart(anchor: Anchor, messages: readonly ModelInputMessage[]): number | undefined {
  const assistant = messages[anchor.prefixLength];
  const from = anchor.prefixLength + 1;
  if (assistant?.role !== "assistant" || !messages[from]) return undefined;
  // 若本地恰好较早插入/删改了内容，不凭消息数量盲切；旧的图片投影不参与此校验。
  if (fingerprintMessages(messages, anchor.prefixLength) !== anchor.prefix) return undefined;
  const text = typeof assistant.content === "string"
    ? assistant.content
    : assistant.content.map((part) => part.type === "text" ? part.text : "").join("");
  if (fingerprintAssistant(text, assistant.toolCalls) !== anchor.assistant) return undefined;
  // 不续接保留有本地构造的额外 assistant 的历史（比如输出上限恢复或服务端工具拆轮）。
  if (!messages.slice(from).some((message) => message.role === "user" || message.role === "tool") ||
      messages.slice(from).some((message) => message.role === "assistant")) return undefined;
  return from;
}

function increment(options: RunModelTextRequestOptions, from: number): RunModelTextRequestOptions {
  return {
    ...options,
    messages: options.messages.slice(from),
    sourceEntries: options.sourceEntries?.slice(from),
    originEntries: options.originEntries?.slice(from),
    latestRealUserMessageIndex: options.latestRealUserMessageIndex === undefined
      ? undefined
      : Math.max(-1, options.latestRealUserMessageIndex - from),
  };
}

function fingerprintMessages(messages: readonly ModelInputMessage[], count: number): string {
  const hash = createHash("sha256");
  for (let i = 0; i < count; i++) {
    const { cacheControl: _cacheControl, ...message } = messages[i]!;
    // cacheControl 随每一轮的最新标记移动，Responses 不发送它。其他变化保守重建。
    hash.update(JSON.stringify(message)).update("\n");
  }
  return hash.digest("hex");
}

function fingerprintAssistant(text: string, tools: readonly ModelToolCall[] | undefined): string {
  return createHash("sha256").update(JSON.stringify([
    text,
    (tools ?? []).map(({ id, name, input }) => [id, name, input]),
  ])).digest("hex");
}

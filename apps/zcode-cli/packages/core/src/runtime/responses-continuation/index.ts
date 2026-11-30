import { createHash } from "node:crypto";
import {
  type ModelInputMessage,
  type ModelResponsesRejection,
  type ModelToolCall,
  type SessionId,
} from "@zcode/contracts";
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
  sessionId: SessionId;
  anchor?: Anchor;
  attempt?: symbol;
  stateless?: boolean;
  readMarker?: Promise<boolean>;
  needsPersistence?: boolean;
}

const STATELESS_ENTRY = "runtime/responses_stateless";
const sessions = new WeakMap<AgentRuntimeInternal, SessionState>();

export async function runWithResponsesContinuation(
  owner: AgentRuntimeInternal,
  options: RunModelTextRequestOptions,
  run: ExecuteResponsesRequest,
): Promise<RuntimeModelTextResult> {
  let current = sessions.get(owner);
  if (!current || current.sessionId !== owner.sessionId) {
    current = { sessionId: owner.sessionId };
    sessions.set(owner, current);
  }
  const state = current;
  const attempt = Symbol();
  state.attempt = attempt;
  const previous = state.anchor;
  // 取出即作废；失败和已取消的请求不能留下旧响应供下一次增量误用。
  state.anchor = undefined;
  // 降级属于会话而非协议。若上一步写盘失败，切到 Chat/Messages 后也要先补写。
  if (state.needsPersistence) await saveStatelessMarker(owner, state);
  const scope = options.model.requestCapabilities?.responsesContinuationScope;
  if (!scope) return run(options);
  const activeScope = scope;
  const isCurrent = () => sessions.get(owner) === state && state.attempt === attempt;

  const savedStateless = state.stateless || await readStatelessMarker(owner, state);
  const stateless = savedStateless || state.stateless;
  const prefix = stateless ? undefined : fingerprintMessages(options.messages, options.messages.length);
  if (stateless) return execute(undefined, undefined, true);
  const continuationStart = isCurrent() && previous?.scope === scope && !options.streamRecovery
    ? findContinuationStart(previous, options.messages)
    : undefined;

  async function execute(from?: number, isFallback?: boolean, stateless?: boolean): Promise<RuntimeModelTextResult> {
    let responseId: unknown;
    let rejection: { reason: ModelResponsesRejection; canReplay: boolean } | undefined;
    let result: RuntimeModelTextResult;
    try {
      result = await run(from === undefined ? options : increment(options, from), {
        scope: activeScope,
        previousResponseId: from === undefined ? undefined : previous?.responseId,
        isFallback,
        stateless,
        onResponseId: (id) => { responseId = id; },
        onRejected: (reason, canReplay) => { rejection = { reason, canReplay }; },
      });
    } catch (error) {
      if (from === undefined || !rejection || !isCurrent()) throw error;
      if (rejection.reason === "session_cannot_continue") {
        // 实测该码也会拒绝刚返回的 ID；重新建立远端链只会让同一个会话再次出错。
        state.stateless = true;
        state.needsPersistence = true;
        await saveStatelessMarker(owner, state);
      }
      // 已输出、取消或迟到的请求不重放；会话降级后的补发同样最多一次。
      if (rejection.canReplay && responseId === undefined && !options.abortSignal?.aborted && isCurrent()) {
        return execute(undefined, true, state.stateless);
      }
      throw error;
    }
    if (prefix !== undefined && !stateless && !state.stateless && isCurrent() && !options.abortSignal?.aborted &&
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

function readStatelessMarker(owner: AgentRuntimeInternal, state: SessionState): boolean | Promise<boolean> {
  const store = owner.sessionStore;
  if (!store?.sessionEntries) return false;
  state.readMarker ??= store.sessionEntries({
    sessionID: state.sessionId,
    type: STATELESS_ENTRY,
  }).then((entries) => {
    state.stateless ||= entries.some((entry) => entry.data === true);
    return !!state.stateless;
  }).catch(() => {
    // 读失败不猜测允许保存；先走无状态，下次再读，不打断当前会话。
    state.readMarker = undefined;
    return true;
  });
  return state.readMarker;
}

async function saveStatelessMarker(owner: AgentRuntimeInternal, state: SessionState): Promise<void> {
  const store = owner.sessionStore;
  if (!store?.saveSessionEntry) return;
  const now = Date.now();
  state.needsPersistence = false;
  try {
    await store.saveSessionEntry({
      id: `${STATELESS_ENTRY}:${state.sessionId}`,
      sessionID: state.sessionId,
      type: STATELESS_ENTRY,
      touchSession: false,
      time: { created: now, updated: now },
      data: true,
    });
  } catch {
    // 存储失败也不能在本 Runtime 重开远端链；下一次请求再尝试持久化。
    state.needsPersistence = true;
    owner.logger?.warn("Failed to persist Responses session fallback", {
      event: "responses_continuation.persist_stateless_failed",
    });
  }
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

import { describe, expect, it } from "vitest";
import {
  ModelErrorCode,
  type ModelNetworkStatusEvent,
  type ModelStreamEvent,
  type ModelUsage,
} from "@zcode/contracts";
import type { AiSdkModelRuntime } from "../src/model/runner.js";
import { executeAdapterGenerateText, executeAdapterStreamText } from "./test-adapter-model.js";
import { TestAiSdkModelAdapter, TestProviderConfigFixture } from "./test-provider-config.js";

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
const MAX_ATTEMPTS = 3;
const EXCLUDED_FINISHES = [
  { finishReason: "length", rawFinishReason: "model_context_window_exceeded" },
  { finishReason: "other", rawFinishReason: "model_context_window_exceeded" },
  { finishReason: "other", rawFinishReason: "context_exceeded" },
  { finishReason: "other", rawFinishReason: "context_length_exceeded" },
  { finishReason: "other", rawFinishReason: "context_window_exceeded" },
  { finishReason: "other", rawFinishReason: "model_context_exceeded" },
  { finishReason: "other", rawFinishReason: "prompt_too_long" },
  { finishReason: "context_window_exceeded", rawFinishReason: undefined },
  { finishReason: "content-filter", rawFinishReason: undefined },
  { finishReason: "other", rawFinishReason: "content_filter" },
  { finishReason: "other", rawFinishReason: "refusal" },
  { finishReason: "other", rawFinishReason: "sensitive" },
] as const;

function harness(
  finishReason: string,
  rawFinishReason: string | undefined,
  rawSource: "direct" | "metadata",
  generatedText = "",
  output: {
    usage?: ModelUsage;
    reasoning?: unknown[];
    toolCalls?: unknown[];
    chunks?: unknown[];
    /** 第二次物理请求的返回值；用于验证首次空响应事件被丢弃、第二次有效输出才释放。 */
    followUp?: {
      text: string;
      finishReason?: string;
      rawFinishReason?: string;
      usage?: ModelUsage;
    };
  } = {},
) {
  let attempts = 0;
  const status: ModelNetworkStatusEvent[] = [];
  const events: ModelStreamEvent[] = [];
  const providerMetadata = {
    fixture: { marker: "preserved" },
    ...(rawSource === "metadata" && rawFinishReason !== undefined ? { rawFinishReason } : {}),
  };
  const completion = {
    finishReason,
    providerMetadata,
    ...(rawSource === "direct" ? { rawFinishReason } : {}),
  };
  const runtime: AiSdkModelRuntime = {
    async generateText() {
      attempts += 1;
      const followUp = attempts === 2 ? output.followUp : undefined;
      return {
        ...completion,
        ...(followUp?.finishReason !== undefined
          ? { finishReason: followUp.finishReason }
          : {}),
        ...(followUp?.rawFinishReason !== undefined
          ? { rawFinishReason: followUp.rawFinishReason }
          : {}),
        text: followUp?.text ?? generatedText,
        reasoning: output.reasoning,
        toolCalls: output.toolCalls,
        usage: followUp?.usage ?? output.usage ?? ZERO_USAGE,
      } as never;
    },
    streamText() {
      attempts += 1;
      const followUp = attempts === 2 ? output.followUp : undefined;
      const currentText = followUp?.text ?? generatedText;
      return {
        fullStream: (async function* () {
          yield { type: "start" };
          if (currentText) yield { type: "text-delta", id: "text", text: currentText };
          for (const chunk of output.chunks ?? []) yield chunk;
          yield {
            type: "finish",
            ...completion,
            ...(followUp?.finishReason !== undefined
              ? { finishReason: followUp.finishReason }
              : {}),
            ...(followUp?.rawFinishReason !== undefined
              ? { rawFinishReason: followUp.rawFinishReason }
              : {}),
            totalUsage: followUp?.usage ?? output.usage ?? ZERO_USAGE,
          };
        })(),
      } as never;
    },
  };
  const adapter = new TestAiSdkModelAdapter({
    registry: new TestProviderConfigFixture({
      providers: {
        test: { kind: "custom", createLanguageModel: (modelId) => ({ modelId }) as never },
      },
    }),
    runtime,
    retry: { maxAttempts: MAX_ATTEMPTS, baseDelayMs: 0, maxDelayMs: 0, jitter: false },
  });
  return {
    status,
    events,
    get attempts() {
      return attempts;
    },
    async read(mode: "stream" | "generate") {
      const request = {
        providerId: "test",
        modelId: "model-a",
        messages: [{ role: "user" as const, content: "Continue the task" }],
        statusSink: { publish: (event: ModelNetworkStatusEvent) => void status.push(event) },
      };
      if (mode === "generate") return executeAdapterGenerateText(adapter, request);
      for await (const event of executeAdapterStreamText(adapter, request)) events.push(event);
      expect(events.at(-1)?.type).toBe("finish");
      return events.at(-1);
    },
  };
}

it("normalizes context overflow when a streamed tool call never passed its completion gate", async () => {
  const run = harness("length", "model_context_window_exceeded", "direct", "", {
    chunks: [
      { type: "tool-input-start", id: "call", toolName: "Read" },
      { type: "tool-call", toolCallId: "call", toolName: "Read", input: { path: "example.txt" } },
    ],
  });
  await expect(run.read("stream")).rejects.toMatchObject({
    code: ModelErrorCode.ModelContextExceeded,
  });
  expect(run.events.some((event) => event.type === "tool_call" || event.type === "finish")).toBe(
    false,
  );
});

describe.each(["stream", "generate"] as const)("%s empty completion finish semantics", (mode) => {
  it.each([
    { finishReason: "other", rawFinishReason: "prompt_too_long", text: "Valid title" },
    { finishReason: "other", rawFinishReason: "context_exceeded", text: '{"passed":false}' },
    { finishReason: "other", rawFinishReason: " MODEL_CONTEXT_WINDOW_EXCEEDED ", text: "partial" },
  ])("returns nonempty $rawFinishReason unchanged for every caller", async (entry) => {
    const run = harness(entry.finishReason, entry.rawFinishReason, "direct", entry.text);
    const result = await run.read(mode);
    expect(result).toMatchObject({ finishReason: entry.finishReason });
    if (mode === "generate")
      expect(result).toMatchObject({
        text: entry.text,
        providerMetadata: { fixture: { marker: "preserved" } },
      });
    if (mode === "stream")
      expect(run.events.filter((event) => event.type === "text_delta")).toMatchObject([
        { text: entry.text },
      ]);
    expect(run.status.some((event) => event.type === "model_request_failed")).toBe(false);
    expect(run.status.filter((event) => event.type === "model_request_completed")).toHaveLength(1);
    expect(run.attempts).toBe(1);
  });

  it("preserves nonzero reported usage on the failed request", async () => {
    const usage = { inputTokens: 80, outputTokens: 5, totalTokens: 85 };
    const run = harness("length", "model_context_window_exceeded", "direct", "", { usage });
    await expect(run.read(mode)).rejects.toMatchObject({
      code: ModelErrorCode.ModelContextExceeded,
      usage,
    });
    expect(run.status.filter((event) => event.type === "model_request_failed")).toMatchObject([
      { usage },
    ]);
    expect(run.status.some((event) => event.type === "model_request_completed")).toBe(false);
    expect(run.events.some((event) => event.type === "finish")).toBe(false);
    expect(run.attempts).toBe(1);
  });

  describe.each([
    { finishReason: "length", rawFinishReason: "model_context_window_exceeded" },
    { finishReason: "other", rawFinishReason: "prompt_too_long" },
  ])("partial $finishReason / $rawFinishReason", (completion) => {
    it.each(["text", "whitespace", "reasoning", "opaque-reasoning", "tool-call"])(
      "preserves partial %s output",
      async (kind) => {
        const opaque = { test: { signature: "retained" } };
        const toolCall = {
          type: "tool-call",
          toolCallId: "call",
          toolName: "Read",
          input: { path: "example.txt" },
        };
        const run = harness(
          completion.finishReason,
          completion.rawFinishReason,
          "metadata",
          kind === "text" ? "partial" : kind === "whitespace" ? " " : "",
          {
            ...(kind === "reasoning" || kind === "opaque-reasoning"
              ? {
                  reasoning: [
                    {
                      type: "reasoning",
                      text: kind === "reasoning" ? "thinking" : "",
                      providerMetadata: opaque,
                    },
                  ],
                  chunks: [
                    { type: "reasoning-start", id: "reasoning" },
                    {
                      type: "reasoning-delta",
                      id: "reasoning",
                      text: kind === "reasoning" ? "thinking" : "",
                      providerMetadata: opaque,
                    },
                    { type: "reasoning-end", id: "reasoning" },
                  ],
                }
              : {}),
            ...(kind === "tool-call" ? { toolCalls: [toolCall], chunks: [toolCall] } : {}),
          },
        );
        expect(await run.read(mode)).toMatchObject({
          finishReason: completion.finishReason,
          providerMetadata: { rawFinishReason: completion.rawFinishReason },
        });
        expect(run.status.filter((event) => event.type === "model_request_completed")).toHaveLength(
          1,
        );
        expect(run.status.some((event) => event.type === "model_request_failed")).toBe(false);
        expect(run.attempts).toBe(1);
      },
    );
  });

  describe.each(["direct", "metadata"] as const)("raw reason from %s", (rawSource) => {
    it.each(
      EXCLUDED_FINISHES.filter(
        (entry) => rawSource === "direct" || entry.rawFinishReason !== undefined,
      ),
    )("does not retry excluded finish $finishReason / $rawFinishReason", async (entry) => {
      const { rawFinishReason } = entry;
      const run = harness(entry.finishReason, rawFinishReason, rawSource);
      const contextLimit = !["content-filter", "content_filter", "refusal", "sensitive"].includes(
        rawFinishReason ?? entry.finishReason,
      );
      if (contextLimit) {
        await expect(run.read(mode)).rejects.toMatchObject({
          code: ModelErrorCode.ModelContextExceeded,
          usage: ZERO_USAGE,
          context: {
            reason: "context_exceeded",
            rawFinishReason,
            finishReason: entry.finishReason,
          },
        });
        expect(run.events.some((event) => event.type === "finish")).toBe(false);
        expect(run.attempts).toBe(1);
        expect(run.status.filter((event) => event.type === "model_request_failed")).toMatchObject([
          { reason: "context_exceeded", retryable: false, usage: ZERO_USAGE },
        ]);
        expect(
          run.status.some(
            (event) =>
              event.type === "model_request_completed" || event.type === "model_retry_scheduled",
          ),
        ).toBe(false);
        return;
      }
      const result = await run.read(mode);

      expect(run.attempts).toBe(1);
      expect(run.status.filter((event) => event.type === "model_request_started")).toHaveLength(1);
      expect(run.status.some((event) => event.type === "model_retry_scheduled")).toBe(false);
      expect(run.status.some((event) => event.type === "model_request_failed")).toBe(false);
      expect(result).toMatchObject({
        finishReason: entry.finishReason,
        usage: ZERO_USAGE,
        providerMetadata: {
          fixture: { marker: "preserved" },
          ...(rawFinishReason !== undefined && (mode === "stream" || rawSource === "metadata")
            ? { rawFinishReason }
            : {}),
        },
      });
      if (mode === "generate" && rawSource === "direct") {
        expect(result).toHaveProperty("providerMetadata", { fixture: { marker: "preserved" } });
      }
    });

    it.each(["stop", "tool-calls", "tool_calls"])(
      "preserves the existing no-retry behavior for %s",
      async (finishReason) => {
        const run = harness(finishReason, "unrecognized_provider_marker", rawSource);
        const result = await run.read(mode);

        expect(run.attempts).toBe(1);
        expect(run.status.some((event) => event.type === "model_retry_scheduled")).toBe(false);
        expect(result).toHaveProperty("finishReason", finishReason);
      },
    );

    it.each(
      [
        { finishReason: "other", rawFinishReason: undefined },
        { finishReason: "length", rawFinishReason: undefined },
        { finishReason: "length", rawFinishReason: "max_tokens" },
        { finishReason: "other", rawFinishReason: "max_output_tokens" },
        { finishReason: "other", rawFinishReason: "end_turn" },
        { finishReason: "unknown", rawFinishReason: "unknown" },
        { finishReason: "other", rawFinishReason: "unrecognized_provider_marker" },
      ].filter((entry) => rawSource === "direct" || entry.rawFinishReason !== undefined),
    )(
      "preserves the existing retry for other finish $finishReason / $rawFinishReason",
      async (entry) => {
        const run = harness(entry.finishReason, entry.rawFinishReason, rawSource);
        const result = await run.read(mode);

        expect(run.attempts).toBe(2);
        expect(run.status.filter((event) => event.type === "model_retry_scheduled")).toHaveLength(
          1,
        );
        expect(result).toHaveProperty("providerMetadata", {
          fixture: { marker: "preserved" },
          ...(entry.rawFinishReason !== undefined && (mode === "stream" || rawSource === "metadata")
            ? { rawFinishReason: entry.rawFinishReason }
            : {}),
        });
      },
    );
  });
});

// 规则 B：服务端正常受理、照实计费但没给正文。输入计费只证明请求被处理，不证明生成了答案；
// 旧判定要求零计费，这类假空会绕过重发直接走成功收口。新增分支只看异常终止白名单、不看计费。
describe("billed empty completion retry (rule B)", () => {
  const BILLED_USAGE = { inputTokens: 1200, outputTokens: 0, totalTokens: 1200 };
  const REASONING_OUTPUT = {
    reasoning: [{ type: "reasoning", text: "thinking" }],
    chunks: [
      { type: "reasoning-start", id: "reasoning" },
      { type: "reasoning-delta", id: "reasoning", text: "thinking" },
      { type: "reasoning-end", id: "reasoning" },
    ],
  };

  it.each([
    { mode: "stream", finishReason: "other" },
    { mode: "stream", finishReason: "unknown" },
    { mode: "stream", finishReason: "error" },
    { mode: "stream", finishReason: " OTHER " },
    { mode: "stream", finishReason: "Error" },
    { mode: "generate", finishReason: "other" },
    { mode: "generate", finishReason: "unknown" },
    { mode: "generate", finishReason: "error" },
    { mode: "generate", finishReason: " OTHER " },
    { mode: "generate", finishReason: "Error" },
  ] as const)(
    "retries once when input is billed but no text is returned ($mode / $finishReason)",
    async ({ mode, finishReason }) => {
      const run = harness(finishReason, undefined, "direct", "", { usage: BILLED_USAGE });
      await run.read(mode);

      expect(run.attempts).toBe(2);
      expect(run.status.filter((event) => event.type === "model_retry_scheduled")).toHaveLength(1);
    },
  );

  it.each(["stream", "generate"] as const)(
    "discards a billed empty first attempt and returns only the second valid output (%s)",
    async (mode) => {
      const run = harness("other", undefined, "direct", "", {
        usage: BILLED_USAGE,
        followUp: {
          text: "valid answer",
          finishReason: "stop",
          usage: { inputTokens: 1200, outputTokens: 5, totalTokens: 1205 },
        },
      });
      const result = await run.read(mode);

      expect(run.attempts).toBe(2);
      expect(run.status.filter((event) => event.type === "model_retry_scheduled")).toHaveLength(1);
      if (mode === "generate") {
        expect(result).toMatchObject({ finishReason: "stop", text: "valid answer" });
      } else {
        // 第一次空 attempt 的 start/finish 不向 core 泄漏，只看到第二次的正文与一次 finish。
        expect(run.events.filter((event) => event.type === "text_delta")).toMatchObject([
          { text: "valid answer" },
        ]);
        expect(run.events.filter((event) => event.type === "finish")).toHaveLength(1);
      }
    },
  );

  it.each(["stream", "generate"] as const)(
    "does not resend when reasoning was already visible (%s)",
    async (mode) => {
      // 非空思考已实时展示，越过 adapter 可重放边界；交给 core 流恢复，不在请求层重发。
      const run = harness("other", undefined, "direct", "", {
        usage: BILLED_USAGE,
        ...REASONING_OUTPUT,
      });
      await run.read(mode);

      expect(run.attempts).toBe(1);
      expect(run.status.some((event) => event.type === "model_retry_scheduled")).toBe(false);
    },
  );

  it.each(["stream", "generate"] as const)(
    "does not resend a billed empty output-limit completion (%s)",
    async (mode) => {
      // 白名单只认 other/unknown/error：非零计费的空内容输出上限不得多发一次物理请求，
      // 否则会改变续写的真实请求数。零计费的同类响应仍按规则 A 保持既有那一次重发。
      // 非标准网关把输出上限归一化成 other、原始标记仍是 max_tokens/max_output_tokens 时同样不多发，
      // 与 core `isOutputTokenLimitFinishReason` 同时看归一化与原始标记的口径一致。
      for (const entry of [
        { finishReason: "length", rawFinishReason: undefined },
        { finishReason: "length", rawFinishReason: "max_tokens" },
        { finishReason: "other", rawFinishReason: "max_tokens" },
        { finishReason: "other", rawFinishReason: "max_output_tokens" },
        { finishReason: "unknown", rawFinishReason: "max_output_tokens" },
        // 归一化只做 trim + 大小写；Provider 原始标记的大小写和空格变体必须同口径。
        { finishReason: "length", rawFinishReason: " MAX_TOKENS " },
        { finishReason: "other", rawFinishReason: " MAX_OUTPUT_TOKENS " },
        { finishReason: "unknown", rawFinishReason: "Max_Output_Tokens" },
      ]) {
        const run = harness(entry.finishReason, entry.rawFinishReason, "direct", "", {
          usage: BILLED_USAGE,
        });
        await run.read(mode);

        expect(run.attempts).toBe(1);
        expect(run.status.some((event) => event.type === "model_retry_scheduled")).toBe(false);
      }
    },
  );

  it.each(["stream", "generate"] as const)(
    "keeps normal stop and content-filter markers out of the billed resend (%s)",
    async (mode) => {
      for (const entry of [
        { finishReason: "stop", rawFinishReason: undefined },
        { finishReason: "tool-calls", rawFinishReason: undefined },
        { finishReason: "other", rawFinishReason: "content_filter" },
        { finishReason: "other", rawFinishReason: "refusal" },
      ]) {
        const run = harness(entry.finishReason, entry.rawFinishReason, "direct", "", {
          usage: BILLED_USAGE,
        });
        await run.read(mode);

        expect(run.attempts).toBe(1);
        expect(run.status.some((event) => event.type === "model_retry_scheduled")).toBe(false);
      }
    },
  );

  it.each(["stream", "generate"] as const)(
    "still fails as context exceeded instead of resending a billed empty overflow (%s)",
    async (mode) => {
      // 超窗有明确原因，走既有失败链交给 core 压缩恢复，不叠加空响应重发。
      const run = harness("other", "model_context_window_exceeded", "direct", "", {
        usage: BILLED_USAGE,
      });

      await expect(run.read(mode)).rejects.toMatchObject({
        code: ModelErrorCode.ModelContextExceeded,
      });
      expect(run.attempts).toBe(1);
      expect(run.status.some((event) => event.type === "model_retry_scheduled")).toBe(false);
    },
  );

  it.each(["stream", "generate"] as const)(
    "does not resend a billed completion that has text (%s)",
    async (mode) => {
      const run = harness("other", undefined, "direct", "valid answer", { usage: BILLED_USAGE });
      await run.read(mode);

      expect(run.attempts).toBe(1);
      expect(run.status.some((event) => event.type === "model_retry_scheduled")).toBe(false);
    },
  );
});

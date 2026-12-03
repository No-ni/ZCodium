import { describe, expect, it } from "vitest";
import {
  CoreErrorType,
  SessionEventType,
  createSessionId,
  modelMessageContentToText,
} from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

describe("AgentRuntime model anomaly guards", () => {
  it("passes model capability through on main model requests", async () => {
    const sessionId = createSessionId("runtime-max-output-tokens");
    const eventStore = createTestSessionEventStore();
    let capturedMaxOutputTokens: number | undefined;

    const runtime = createTestAgentRuntime(
      sessionId,
      {
        maxOutputTokens: 131_072,
      },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            capturedMaxOutputTokens = request.options?.maxOutputTokens;
            return {
              finishReason: "stop",
              text: "ok",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("check max output token passthrough");

    expect(capturedMaxOutputTokens).toBe(131_072);
  });

  it("uses the 32k fallback on main requests when the model does not declare a limit", async () => {
    const sessionId = createSessionId("runtime-default-output-tokens");
    let capturedMaxOutputTokens: number | undefined;

    const runtime = createTestAgentRuntime(
      sessionId,
      {},
      {
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            capturedMaxOutputTokens = request.options?.maxOutputTokens;
            return {
              finishReason: "stop",
              text: "ok",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("check default max output tokens");

    expect(capturedMaxOutputTokens).toBe(32_000);
  });

  it("fails visibly when the provider returns an empty non-stop result", async () => {
    const sessionId = createSessionId("runtime-empty-non-stop-model-result");
    const eventStore = createTestSessionEventStore();

    const runtime = createTestAgentRuntime(
      sessionId,
      {},
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            return {
              finishReason: "error",
              providerMetadata: { finishReason: "error" },
              text: "",
              usage: {
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
              },
            };
          },
        } as never),
      },
    );

    await expect(runtime.executeTurn("trigger empty model result")).rejects.toMatchObject({
      message: "Model returned no text and no tool calls before completing the turn.",
      type: CoreErrorType.ModelError,
    });

    const events = await eventStore.getEvents(sessionId);
    const turnError = events.find((event) => event.type === SessionEventType.TurnError);
    expect(turnError?.payload).toMatchObject({
      error: {
        attribution: {
          modelId: expect.any(String),
          providerId: expect.any(String),
          reason: "empty_model_response",
          source: "provider",
        },
        message: "Model returned no text and no tool calls before completing the turn.",
        type: CoreErrorType.ModelError,
      },
    });
  });

  // 规则 B：服务端正常受理并照实计费，但没给正文。输入计费只证明请求被处理，不证明生成了答案；
  // 旧判定要求零计费，这类真实网关最常见的假空会静默成功，用户看不到回复也看不到重试入口。
  it.each(["other", "unknown", "error", " OTHER ", "Error"])(
    "fails visibly when the provider bills input but returns no text (%s)",
    async (finishReason) => {
      const sessionId = createSessionId(`runtime-billed-empty-${finishReason}`);
      const eventStore = createTestSessionEventStore();

      const runtime = createTestAgentRuntime(
        sessionId,
        {},
        {
          eventStore,
          modelFactory: createTestModelFactory({
            async generateText() {
              return {
                finishReason,
                providerMetadata: { finishReason },
                text: "",
                usage: { inputTokens: 1200, outputTokens: 0, totalTokens: 1200 },
              };
            },
          } as never),
        },
      );

      await expect(runtime.executeTurn("trigger billed empty result")).rejects.toMatchObject({
        message: "Model returned no text and no tool calls before completing the turn.",
        type: CoreErrorType.ModelError,
      });

      const events = await eventStore.getEvents(sessionId);
      const turnError = events.find((event) => event.type === SessionEventType.TurnError);
      expect(turnError?.payload).toMatchObject({
        error: {
          attribution: { reason: "empty_model_response", source: "provider" },
          type: CoreErrorType.ModelError,
        },
      });
    },
  );

  it("fails visibly when the raw finish marker is unrecognized but the normalized finish is abnormal", async () => {
    const sessionId = createSessionId("runtime-billed-empty-unrecognized-raw-marker");
    const eventStore = createTestSessionEventStore();

    const runtime = createTestAgentRuntime(
      sessionId,
      {},
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            return {
              finishReason: "other",
              providerMetadata: { rawFinishReason: "gateway_unrecognized_marker" },
              text: "",
              usage: { inputTokens: 900, outputTokens: 0, totalTokens: 900 },
            };
          },
        } as never),
      },
    );

    // 规则 B 不要求原始标记为空：前置分类已排除输出上限/超窗/安全拦截，未识别标记更应判失败。
    await expect(runtime.executeTurn("trigger unrecognized raw marker")).rejects.toMatchObject({
      message: "Model returned no text and no tool calls before completing the turn.",
      type: CoreErrorType.ModelError,
    });
  });

  it("fails visibly when only reasoning is present and the abnormal finish is billed", async () => {
    const sessionId = createSessionId("runtime-billed-reasoning-only-empty");
    const eventStore = createTestSessionEventStore();

    const runtime = createTestAgentRuntime(
      sessionId,
      {},
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            return {
              finishReason: "other",
              providerMetadata: { rawFinishReason: "other" },
              reasoning: [{ type: "reasoning", text: "Let me think about the answer." }],
              text: "",
              usage: { inputTokens: 1500, outputTokens: 40, totalTokens: 1540 },
            };
          },
        } as never),
      },
    );

    // 规则 B 不看思考，与内容安全拦截判定同口径：没有正文答案即失败。
    await expect(runtime.executeTurn("trigger billed reasoning-only result")).rejects.toMatchObject({
      message: "Model returned no text and no tool calls before completing the turn.",
      type: CoreErrorType.ModelError,
    });
  });

  it("prefers provider business metadata over suspicious empty when the empty result is billed", async () => {
    const sessionId = createSessionId("runtime-billed-empty-with-business-metadata");
    const eventStore = createTestSessionEventStore();

    const runtime = createTestAgentRuntime(
      sessionId,
      {},
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            return {
              finishReason: "error",
              providerMetadata: {
                response: { body: { code: 1005, msg: "配额不足", success: false } },
              },
              text: "",
              usage: { inputTokens: 800, outputTokens: 0, totalTokens: 800 },
            };
          },
        } as never),
      },
    );

    await expect(runtime.executeTurn("trigger billed business error")).rejects.toMatchObject({
      message: "配额不足",
      type: CoreErrorType.ModelError,
    });

    const events = await eventStore.getEvents(sessionId);
    const turnError = events.find((event) => event.type === SessionEventType.TurnError);
    expect(turnError?.payload).toMatchObject({ error: { code: "1005", message: "配额不足" } });
  });

  it("keeps the known boundary: a normal stop with empty content is not an empty-response failure", async () => {
    const sessionId = createSessionId("runtime-normal-stop-empty-content");
    const eventStore = createTestSessionEventStore();

    const runtime = createTestAgentRuntime(
      sessionId,
      {},
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            return {
              finishReason: "stop",
              providerMetadata: undefined,
              text: "",
              usage: { inputTokens: 700, outputTokens: 0, totalTokens: 700 },
            };
          },
        } as never),
      },
    );

    // 正常结束但没给内容有合法语义（如自动化流程要求模型不回复），本次不纳入判失败。
    await runtime.executeTurn("trigger normal stop with empty content");

    const events = await eventStore.getEvents(sessionId);
    expect(events.some((event) => event.type === SessionEventType.TurnError)).toBe(false);
  });

  it.each([
    { finishReason: "other", rawFinishReason: "sensitive" },
    { finishReason: "content-filter", rawFinishReason: undefined },
  ])(
    "fails once without retry when the provider content filter blocks output ($finishReason / $rawFinishReason)",
    async ({ finishReason, rawFinishReason }) => {
      const sessionId = createSessionId(`runtime-content-filtered-${finishReason}`);
      const eventStore = createTestSessionEventStore();
      let calls = 0;

      const runtime = createTestAgentRuntime(
        sessionId,
        {},
        {
          eventStore,
          modelFactory: createTestModelFactory({
            async generateText() {
              calls += 1;
              // GLM 在思考中途触发输出审核：只有 reasoning，无正文、usage 全零。
              return {
                finishReason,
                providerMetadata: rawFinishReason ? { rawFinishReason } : undefined,
                reasoning: [{ type: "reasoning", text: "Now I'll write the news page." }],
                text: "",
                usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
              };
            },
          } as never),
        },
      );

      await expect(runtime.executeTurn("trigger content filter")).rejects.toMatchObject({
        message: "Model output was blocked by the provider's content safety filter.",
        retryable: false,
        type: CoreErrorType.ModelError,
      });
      expect(calls).toBe(1);

      const events = await eventStore.getEvents(sessionId);
      const turnError = events.find((event) => event.type === SessionEventType.TurnError);
      expect(turnError?.payload).toMatchObject({
        error: {
          attribution: { reason: "content_filter", source: "provider" },
          message: "Model output was blocked by the provider's content safety filter.",
        },
      });
    },
  );

  it("prefers provider business metadata over suspicious empty when security verification fails", async () => {
    const sessionId = createSessionId("runtime-empty-with-provider-business-metadata");
    const eventStore = createTestSessionEventStore();

    const runtime = createTestAgentRuntime(
      sessionId,
      {},
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            return {
              finishReason: "error",
              providerMetadata: {
                response: {
                  body: {
                    code: 3007,
                    msg: "安全校验失败",
                    success: false,
                  },
                },
              },
              text: "",
              usage: {
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
              },
            };
          },
        } as never),
      },
    );

    await expect(runtime.executeTurn("trigger provider business error")).rejects.toMatchObject({
      message: "安全校验失败",
      type: CoreErrorType.ModelError,
    });

    const events = await eventStore.getEvents(sessionId);
    const turnError = events.find((event) => event.type === SessionEventType.TurnError);
    expect(turnError?.payload).toMatchObject({
      error: {
        code: "3007",
        message: "安全校验失败",
        type: CoreErrorType.ModelError,
      },
    });
  });

  it("continues a streaming successful raw output-limit before suspicious empty", async () => {
    const sessionId = createSessionId("runtime-stream-empty-context-overflow");
    const eventStore = createTestSessionEventStore();
    const requestTexts: string[] = [];

    const runtime = createTestAgentRuntime(
      sessionId,
      {
        modelStreaming: "on",
      },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          async generateText() {
            throw new Error("streaming path expected");
          },
          async *streamText(request: any) {
            requestTexts.push(
              request.messages
                .map((message: any) => modelMessageContentToText(message.content))
                .join("\n"),
            );
            if (requestTexts.length > 1) {
              yield { type: "text_delta", text: "done" };
              yield {
                type: "finish",
                finishReason: "stop",
                model: request.model,
                usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
              };
              return;
            }
            yield {
              type: "finish",
              finishReason: "other",
              // Core 必须与 adapter 一样对原始标记做 trim + 大小写归一化；
              // 精确匹配会让非标准网关的空 output-limit 落入规则 B 的失败分支。
              providerMetadata: { rawFinishReason: " MAX_OUTPUT_TOKENS " },
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            };
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("trigger streaming context overflow");

    const events = await eventStore.getEvents(sessionId);
    expect(result.response).toBe("done");
    expect(requestTexts).toHaveLength(2);
    expect(requestTexts[1]).toContain("Output token limit hit. Resume directly");
    expect(events.some((event) => event.type === SessionEventType.TurnError)).toBe(false);
  });

  it("injects a repeated tool call warning after the third identical call", async () => {
    const sessionId = createSessionId("runtime-repeated-tool-call-warning");
    const eventStore = createTestSessionEventStore();
    const registry = createToolRegistry();
    const requestContexts: string[] = [];
    let executedToolCount = 0;
    let modelCallCount = 0;

    registry.register({
      inputSchema: {},
      metadata: {
        concurrentSafe: true,
        destructive: false,
        name: "Noop",
        needsApproval: false,
        readOnly: true,
        riskLevel: "low",
        sideEffectScope: "none",
      },
      handler: async () => {
        executedToolCount += 1;
        return "ok";
      },
    });

    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo" },
      {
        eventStore,
        toolRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            modelCallCount += 1;
            requestContexts.push(
              request.messages
                .map((message: { content: unknown }) => modelMessageContentToText(message.content))
                .join("\n---\n"),
            );

            if (modelCallCount === 1) {
              return toolCallResponse({
                id: "noop-1",
                name: "Noop",
                input: { path: "README.md", limit: 5 },
              });
            }
            if (modelCallCount === 2) {
              return toolCallResponse({
                id: "noop-2",
                name: "Noop",
                input: { limit: 5, path: "README.md" },
              });
            }
            if (modelCallCount === 3) {
              return toolCallResponse({
                id: "noop-3",
                name: "Noop",
                input: { path: "README.md", limit: 5 },
              });
            }

            return stopResponse("done");
          },
        } as never),
      },
    );

    const result = await runtime.executeTurn("trigger repeated tool calls");
    const events = await eventStore.getEvents(sessionId);
    const warningEvents = events.filter(
      (event) => event.type === SessionEventType.ModelAnomalyWarning,
    );

    expect(result.response).toBe("done");
    expect(executedToolCount).toBe(3);
    expect(warningEvents).toHaveLength(1);
    expect(warningEvents[0]?.payload).toMatchObject({
      category: "repeated_tool_call",
      observedCount: 3,
      threshold: 3,
      toolCallId: "noop-3",
      toolName: "Noop",
      warningInjected: true,
    });
    expect(requestContexts[3]).toContain(
      "You have called Noop with the same input 3 times in a row.",
    );
  });

  it("resets the repeated-call streak when the tool input changes", async () => {
    const sessionId = createSessionId("runtime-repeated-tool-call-reset");
    const eventStore = createTestSessionEventStore();
    const registry = createToolRegistry();
    let executedToolCount = 0;
    let modelCallCount = 0;

    registry.register({
      inputSchema: {},
      metadata: {
        concurrentSafe: true,
        destructive: false,
        name: "Noop",
        needsApproval: false,
        readOnly: true,
        riskLevel: "low",
        sideEffectScope: "none",
      },
      handler: async () => {
        executedToolCount += 1;
        return "ok";
      },
    });

    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo" },
      {
        eventStore,
        toolRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            modelCallCount += 1;
            if (modelCallCount === 1) {
              return toolCallResponse({
                id: "noop-a1",
                name: "Noop",
                input: { path: "README.md" },
              });
            }
            if (modelCallCount === 2) {
              return toolCallResponse({
                id: "noop-a2",
                name: "Noop",
                input: { path: "README.md" },
              });
            }
            if (modelCallCount === 3) {
              return toolCallResponse({
                id: "noop-b1",
                name: "Noop",
                input: { path: "package.json" },
              });
            }
            if (modelCallCount === 4) {
              return toolCallResponse({
                id: "noop-b2",
                name: "Noop",
                input: { path: "package.json" },
              });
            }
            if (modelCallCount === 5) {
              return toolCallResponse({
                id: "noop-b3",
                name: "Noop",
                input: { path: "package.json" },
              });
            }

            return stopResponse("done");
          },
        } as never),
      },
    );

    await runtime.executeTurn("reset repeated tool call streak");
    const events = await eventStore.getEvents(sessionId);
    const warningEvents = events.filter(
      (event) => event.type === SessionEventType.ModelAnomalyWarning,
    );

    expect(executedToolCount).toBe(5);
    expect(warningEvents).toHaveLength(1);
    expect(warningEvents[0]?.payload).toMatchObject({
      observedCount: 3,
      toolCallId: "noop-b3",
      toolName: "Noop",
    });
  });

  it("injects a tool call budget warning when the configured threshold is crossed", async () => {
    const sessionId = createSessionId("runtime-tool-call-budget-warning");
    const eventStore = createTestSessionEventStore();
    const registry = createToolRegistry();
    const requestContexts: string[] = [];
    let executedToolCount = 0;
    let modelCallCount = 0;

    registry.register({
      inputSchema: {},
      metadata: {
        concurrentSafe: true,
        destructive: false,
        name: "Noop",
        needsApproval: false,
        readOnly: true,
        riskLevel: "low",
        sideEffectScope: "none",
      },
      handler: async () => {
        executedToolCount += 1;
        return "ok";
      },
    });

    const runtime = createTestAgentRuntime(
      sessionId,
      {
        mode: "yolo",
        modelAnomalyGuard: {
          toolCallWarningThreshold: 2,
        },
      },
      {
        eventStore,
        toolRegistry: registry,
        modelFactory: createTestModelFactory({
          async generateText(request: any) {
            modelCallCount += 1;
            requestContexts.push(
              request.messages
                .map((message: { content: unknown }) => modelMessageContentToText(message.content))
                .join("\n---\n"),
            );

            if (modelCallCount <= 2) {
              return toolCallResponse({
                id: `noop-${modelCallCount}`,
                name: "Noop",
                input: { step: modelCallCount },
              });
            }

            return stopResponse("done");
          },
        } as never),
      },
    );

    await runtime.executeTurn("trigger tool call budget warning");
    const events = await eventStore.getEvents(sessionId);
    const warningEvents = events.filter(
      (event) => event.type === SessionEventType.ModelAnomalyWarning,
    );

    expect(executedToolCount).toBe(2);
    expect(warningEvents).toHaveLength(1);
    expect(warningEvents[0]?.payload).toMatchObject({
      category: "tool_call_budget",
      observedCount: 2,
      threshold: 2,
      warningInjected: true,
    });
    expect(requestContexts[2]).toContain("This turn has already made 2 tool calls.");
  });
});

function toolCallResponse(toolCall: { id: string; name: string; input: unknown }) {
  return {
    finishReason: "tool-calls",
    providerMetadata: undefined,
    text: "",
    toolCalls: [toolCall],
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
    },
  };
}

function stopResponse(text: string) {
  return {
    finishReason: "stop",
    providerMetadata: undefined,
    text,
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
    },
  };
}

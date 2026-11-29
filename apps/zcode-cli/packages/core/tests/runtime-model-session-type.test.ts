import { describe, expect, it } from "vitest";
import {
  createRootTraceContext,
  createSessionId,
  getCurrentModelInvocationContext,
  runWithModelInvocationContext,
  type ModelInvocationContext,
  type SessionTaskType,
} from "@zcode/contracts";
import type { SummaryModelPurpose } from "@zcode/shared/model-selection";
import { createRuntimeModel, resolvePreferredSummaryModel } from "../src/runtime/methods/runtime-model.js";
import { generateTitleCandidate } from "../src/runtime/methods/title-generation-sidecar.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const selection = { providerId: "test", modelId: "model" };
const request = { messages: [{ role: "user" as const, content: "hello" }] };
const result = { text: '{"title":"Session title"}', finishReason: "stop" as const };

function createRuntime(
  taskType: SessionTaskType,
  seen: ModelInvocationContext[],
  finishTitleStream = true,
  resolveSummaryModelSelection?: (purpose: SummaryModelPurpose) => Promise<typeof selection | undefined>,
) {
  return createTestAgentRuntime(
    createSessionId(`session-type-${taskType}`),
    { modelSelection: selection, taskType },
    {
      eventStore: createTestSessionEventStore(),
      resolveSummaryModelSelection,
      modelFactory: createTestModelFactory({
        async generateText(_request, observation) {
          if (observation.invocationContext?.modelCall?.operation?.endsWith("title_generation")) {
            throw new Error("title sidecars must stream");
          }
          seen.push(observation.invocationContext!);
          return result;
        },
        async *streamText() {
          // 在 iterator 真正消费时观察上下文，覆盖 stream 创建与消费跨异步边界的情形。
          await Promise.resolve();
          seen.push(getCurrentModelInvocationContext()!);
          yield { type: "text_delta", text: '{"title":"Session' };
          yield { type: "text_delta", text: ' title"}' };
          if (finishTitleStream) yield { type: "finish", finishReason: "stop", usage: {} };
        },
      }),
    },
  );
}

describe("runtime model session attribution", () => {
  it.each([
    ["interactive", "main"],
    ["subagent_child", "subagent"],
    ["selection_side_chat", "side_chat"],
    ["workflow_child", "other"],
  ] as const)("%s binds its session type independently of purpose", async (taskType, expected) => {
    const seen: ModelInvocationContext[] = [];
    const runtime = createRuntime(taskType, seen);
    const model = createRuntimeModel(runtime as never, { selection }).bind({ maxOutputTokens: 64 });
    await Promise.all(
      ["main_turn", "compact", "session_title", "project_memory_recall"].map((querySource) =>
        runWithModelInvocationContext(
          { metadata: { querySource }, modelRequestSessionType: "other" },
          () => model.generateText(request),
        ),
      ),
    );
    const stream = runWithModelInvocationContext(
      { metadata: { querySource: "web_search_tool" }, modelRequestSessionType: "other" },
      () => model.streamText(request),
    );
    for await (const _event of stream) {
      /* 消费完整流。 */
    }
    expect(seen.map((context) => context.modelRequestSessionType)).toEqual([
      expected,
      expected,
      expected,
      expected,
      expected,
    ]);
    expect(seen.map((context) => context.metadata?.querySource)).toEqual([
      "main_turn",
      "compact",
      "session_title",
      "project_memory_recall",
      "web_search_tool",
    ]);
    expect(getCurrentModelInvocationContext()).toBeUndefined();
  });

  it("uses only the title preference for session and goal titles, without changing the main model", async () => {
    const purposes: SummaryModelPurpose[] = [];
    let preferred: typeof selection | undefined = { providerId: "private", modelId: "title" };
    const runtime = createRuntime("interactive", [], true, async (purpose) => {
      purposes.push(purpose);
      return purpose === "title" ? preferred : { providerId: "private", modelId: "memory" };
    });
    const generate = (querySource: string) => generateTitleCandidate.call(runtime as never, "Improve headers", {
      querySource,
      traceContext: createRootTraceContext({ sessionId: runtime.getSessionId() }),
    });
    expect((await generate("session_title"))?.modelSelection.modelId).toBe("title");
    expect((await generate("goal_summary_title"))?.modelSelection.modelId).toBe("title");
    preferred = undefined;
    expect((await generate("session_title"))?.modelSelection).toEqual(selection);
    expect(purposes).toEqual(["title", "title", "title"]);
  });

  it("rejects a stale reasoning level or model identity for the selected purpose", async () => {
    const saved = { providerId: "private", modelId: "memory", options: { reasoningLevel: "low" } };
    const modelFactory = createTestModelFactory({ reasoningLevels: ["low"] });
    const runtime = {
      config: { taskType: "interactive", modelSelection: selection },
      resolveSummaryModelSelection: async (purpose: SummaryModelPurpose) => purpose === "memory" ? saved : undefined,
      modelFactory,
    } as unknown as Parameters<typeof resolvePreferredSummaryModel>[0];
    const first = await resolvePreferredSummaryModel(runtime, "memory");
    expect(first?.selection).toEqual(saved);
    expect(await resolvePreferredSummaryModel(runtime, "title")).toBeNull();
    const invalidOptions = {
      ...runtime,
      resolveSummaryModelSelection: async () => ({ ...saved, options: { reasoningLevel: "unsupported" } }),
    };
    expect(await resolvePreferredSummaryModel(invalidOptions, "memory")).toBeNull();
    const remapped = { ...runtime, modelFactory: () => modelFactory({ selection }) };
    expect(await resolvePreferredSummaryModel(remapped, "memory")).toBeNull();
  });

  it("discards a complete-looking title if its stream ends without a finish event", async () => {
    const runtime = createRuntime("interactive", [], false);
    await expect(
      generateTitleCandidate.call(runtime as never, "Improve headers", {
        querySource: "session_title",
        traceContext: createRootTraceContext({ sessionId: runtime.getSessionId() }),
      }),
    ).rejects.toThrow("ended without a finish event");
  });

  it("concurrent main and subagent models retain their own session classification", async () => {
    const seen: ModelInvocationContext[] = [];
    await Promise.all(
      (["interactive", "subagent_child"] as const).map(async (taskType) => {
        const runtime = createRuntime(taskType, seen);
        const model = createRuntimeModel(runtime as never, { selection });
        const stream = runWithModelInvocationContext(
          { metadata: { querySource: "project_memory_recall" } },
          () => model.streamText(request),
        );
        for await (const _event of stream) {
          /* 消费完整流。 */
        }
      }),
    );
    expect(seen.map((context) => context.modelRequestSessionType).sort()).toEqual([
      "main",
      "subagent",
    ]);
  });

  it.each([
    ["interactive", "main"],
    ["subagent_child", "subagent"],
    ["selection_side_chat", "side_chat"],
  ] as const)(
    "%s title sidecars use the runtime session rather than the triggering trace session",
    async (taskType, expected) => {
      const seen: ModelInvocationContext[] = [];
      const runtime = createRuntime(taskType, seen);
      for (const [querySource, triggerSession] of [
        ["session_title", undefined],
        ["goal_summary_title", createSessionId("other-trigger")],
      ] as const) {
        const candidate = await generateTitleCandidate.call(runtime as never, "Improve headers", {
          querySource,
          traceContext: createRootTraceContext({ sessionId: triggerSession }),
        });
        expect(candidate?.title).toBe("Session title");
      }
      expect(
        seen.map((context) => [
          context.modelRequestSessionType,
          context.metadata?.querySource,
          context.traceContext?.sessionId,
        ]),
      ).toEqual([
        [expected, "session_title", runtime.getSessionId()],
        [expected, "goal_summary_title", runtime.getSessionId()],
      ]);
    },
  );
});

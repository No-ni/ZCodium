import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRootTraceContext, createSessionId, createToolCallId, type ModelRequest } from "@zcode/contracts";
import { DEFAULT_MODEL_IMAGE_POLICY } from "@zcode/shared";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { MemoryFileSystem } from "./memory-test-utils.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import { done, initial, usage } from "./subagent-profile-scenario.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestImageArtifactStore } from "./test-image-artifact-store.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

describe("subagent child image policy", () => {
  it("uses the parent policy to omit oversized tool images from the child request", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-subagent-image-policy-"));
    const imagePath = join(tempRoot, "sample.png");
    const fileSystemPort = new MemoryFileSystem({ [imagePath]: "x".repeat(1500) });
    const parentSessionId = createSessionId("parent-image-policy");
    const resolveModelImagePolicy = vi.fn(async () => ({
      ...DEFAULT_MODEL_IMAGE_POLICY,
      imageKb: 1,
    }));
    const requests: ModelRequest[] = [];
    const runtime = createTestAgentRuntime(
      parentSessionId,
      { mode: "yolo", compact: { enabled: false }, titleGeneration: { enabled: false } },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: createRecordingSubagentSessionStore(),
        artifactStore: createTestImageArtifactStore(),
        fileSystemPort,
        imageProcessorPort: {
          async prepareForModel({ data, mediaType }) {
            return {
              data,
              mediaType,
              width: 64,
              height: 64,
              originalWidth: 64,
              originalHeight: 64,
              compressed: false,
              resized: false,
              strategy: "original",
              originalSizeBytes: data.length,
              transformedSizeBytes: data.length,
            };
          },
        },
        getAgentDefinitions: () => ({ activeAgents: [initial()] }),
        modelFactory: createTestModelFactory({
          async generateText(request) {
            requests.push(request);
            if (requests.length !== 1) return done();
            return {
              finishReason: "tool-calls",
              text: "",
              usage,
              toolCalls: [{ id: "read_image", name: "Read", input: { file_path: imagePath } }],
            };
          },
        }),
        resolveModelImagePolicy,
      },
    );
    const port = (runtime as unknown as AgentRuntimeInternal).subagentPort!;
    try {
      const result = await port.run({
        sessionId: parentSessionId,
        parentToolCallId: createToolCallId("call_image_policy_inheritance"),
        agentType: "reviewer",
        description: "image policy inheritance",
        prompt: "go",
        workingDirectory: tempRoot,
        workspaceRoot: tempRoot,
        trace: createRootTraceContext({ sessionId: parentSessionId }),
      });

      // 子代理真的执行 Read 并抵达下一次模型请求，继承丢失会保留未超 40 MiB 的原图。
      expect(result.status).toBe("completed");
      expect(fileSystemPort.readRequests).toContainEqual(expect.objectContaining({ path: imagePath }));
      expect(requests).toHaveLength(2);
      const outbound = JSON.stringify(requests[1]?.messages);
      expect(outbound).toContain("Media omitted");
      expect(outbound).not.toContain("data:image/png;base64,");
      expect(resolveModelImagePolicy).toHaveBeenCalledTimes(1);
    } finally {
      await port.close?.();
      runtime.beginShutdown();
      await rm(tempRoot, { force: true, recursive: true });
    }
  });
});

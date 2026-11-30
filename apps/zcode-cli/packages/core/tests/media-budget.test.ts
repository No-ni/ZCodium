import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MODEL_IMAGE_POLICY,
  appSettingsPatchSchema,
  appSettingsSchema,
  modelImagePolicySchema,
  zcodeSessionRuntimePreferencesResultSchema,
} from "@zcode/shared";
import { CoreErrorType, createMessageId, createRootTraceContext, createSessionId, type ModelInputMessage } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { RunModelTextRequestOptions } from "../src/runtime/types.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import {
  DEFAULT_MODEL_REQUEST_MEDIA_BUDGET_BYTES,
  projectMessagesForMediaBudget,
  projectRequestImages,
} from "../src/runtime/helpers/media-budget.js";
import { runWithResponsesContinuation } from "../src/runtime/responses-continuation/index.js";
import { projectCompactMediaForRetry } from "../src/runtime/helpers/compact-media.js";
import { isModelMediaTooLargeError } from "../src/runtime/helpers/model-errors.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestImageArtifactStore } from "./test-image-artifact-store.js";
import { createTestRuntimeModel } from "./test-runtime-model.js";
import { createTestModelFactory } from "./test-runtime-model.js";

describe("model request media budget", () => {
  it("keeps latest user media and strips older media when the budget is exceeded", () => {
    const oldImage = imageBlock("old", 80);
    const currentImage = imageBlock("current", 60);
    const result = projectMessagesForMediaBudget(
      [
        { role: "user", content: [{ type: "text", text: "old" }, oldImage] },
        { role: "assistant", content: "old answer" },
        { role: "user", content: [{ type: "text", text: "current" }, currentImage] },
      ],
      { maxMediaBytes: currentImage.dataUrl.length + 10 },
    );

    const oldContent = result.messages[0]!.content;
    const currentContent = result.messages[2]!.content;
    expect(result.omittedMediaCount).toBe(1);
    expect(Array.isArray(oldContent) ? oldContent[1] : undefined).toMatchObject({
      type: "text",
      text: expect.stringContaining("Media omitted"),
    });
    expect(Array.isArray(currentContent) ? currentContent[1] : undefined).toMatchObject({
      type: "image",
      source: { placeholder: "current" },
    });
  });

  it("does not treat cache-control on a meta user message as the latest real user media marker", () => {
    const currentImage = imageBlock("current", 60);
    const metaImage = imageBlock("meta", 120);
    const result = projectMessagesForMediaBudget(
      [
        {
          role: "user",
          content: [{ type: "text", text: "current prompt" }, currentImage],
        },
        {
          role: "user",
          cacheControl: { type: "ephemeral" },
          content: [
            {
              type: "text",
              text: "<system-reminder>\noutput style reminder\n</system-reminder>",
            },
            metaImage,
          ],
        },
      ],
      { maxMediaBytes: currentImage.dataUrl.length + 10 },
    );

    const currentContent = result.messages[0]!.content;
    const metaContent = result.messages[1]!.content;
    expect(result.omittedMediaCount).toBe(1);
    expect(Array.isArray(currentContent) ? currentContent[1] : undefined).toMatchObject({
      type: "image",
      source: { placeholder: "current" },
    });
    expect(Array.isArray(metaContent) ? metaContent[1] : undefined).toMatchObject({
      type: "text",
      text: expect.stringContaining("Media omitted"),
    });
  });

  it("throws before provider calls when the current user media exceeds the budget", () => {
    const tooLargeImage = imageBlock("current", 128);
    let thrown: unknown;

    try {
      projectMessagesForMediaBudget([{ role: "user", content: [tooLargeImage] }], {
        maxMediaBytes: tooLargeImage.dataUrl.length - 1,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      code: "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE",
      context: expect.objectContaining({
        code: "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE",
      }),
      type: CoreErrorType.InvalidInput,
      recoverable: true,
    });
  });

  it("throws for oversized current user media when the prompt starts with a literal system-reminder tag", async () => {
    let modelCallCount = 0;
    const runtime = createTestAgentRuntime(
      createSessionId("runtime-media-budget-literal-system-reminder"),
      {
        mode: "plan",
        workingDirectory: "/tmp/zcode-runtime-media-budget-literal-system-reminder",
      },
      {
        artifactStore: createTestImageArtifactStore(),
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText() {
            modelCallCount++;
            return {
              finishReason: "stop",
              text: "unexpected",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );
    // 16 个附件共享同一字符串引用：逻辑请求体超过 40MiB，同时避免测试重复分配大 payload。
    const sharedImageDataUrl = imageDataUrl(5 * 1024 * 1024);
    const attachments = Array.from({ length: 16 }, (_, index) => ({
      type: "image" as const,
      path: `[image #${index + 1}]`,
      content: sharedImageDataUrl,
    }));
    let thrown: unknown;

    try {
      await runtime.executeTurn(
        "<system-reminder>\nuser typed this literal tag\n</system-reminder>",
        attachments,
      );
    } catch (error) {
      thrown = error;
    }

    expect(modelCallCount).toBe(0);
    expect((thrown as { cause?: unknown }).cause).toMatchObject({
      type: CoreErrorType.InvalidInput,
      recoverable: true,
    });
  });

  it("strips all media for zero-budget generic projections", () => {
    const image = imageBlock("old", 32);
    const result = projectMessagesForMediaBudget(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "old" },
            image,
            { type: "video", mediaType: "video/mp4", dataUrl: "data:video/mp4;base64,AAAA" },
          ],
        },
      ],
      { maxMediaBytes: 0, preserveLatestUserMedia: false },
    );

    expect(result.retainedMediaCount).toBe(0);
    expect(result.omittedMediaCount).toBe(2);
    expect(result.projectedMediaBytes).toBe(0);
  });

  it("does not count unchanged compact text blocks as replaced media", () => {
    const messages: ModelInputMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "already text" },
          { type: "text", text: "still text" },
        ],
      },
    ];

    const result = projectCompactMediaForRetry(messages);

    expect(result.replacedMediaCount).toBe(0);
    expect(result.messages[0]).toBe(messages[0]);
  });

  it.each([
    { type: "image" as const, dataUrl: "data:image/png;base64,/w==" },
    { type: "video" as const, mediaType: "video/mp4", dataUrl: "data:video/mp4;base64,/w==" },
    {
      type: "file" as const,
      mediaType: "application/pdf",
      dataUrl: "data:application/pdf;base64,/w==",
    },
    { type: "file" as const, mediaType: "audio/wav", dataUrl: "data:audio/wav;base64,/w==" },
  ])("counts the complete $type data URL and uses the shared error code", (block) => {
    const messages: ModelInputMessage[] = [{ role: "user", content: [block] }];
    const bytes = Buffer.byteLength(block.dataUrl);
    const result = projectMessagesForMediaBudget(messages, { maxMediaBytes: bytes });

    expect(result.messages).toBe(messages);
    expect(result.totalMediaBytes).toBe(bytes);
    expect(() => projectMessagesForMediaBudget(messages, { maxMediaBytes: bytes - 1 })).toThrow(
      expect.objectContaining({
        code: "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE",
        type: CoreErrorType.InvalidInput,
        recoverable: true,
      }),
    );
  });

  it("shares one budget across current image and video attachments", () => {
    const image = imageBlock("current", 20);
    const video = {
      type: "video" as const,
      mediaType: "video/mp4",
      dataUrl: "data:video/mp4;base64,AAAA",
    };
    const messages: ModelInputMessage[] = [{ role: "user", content: [image, video] }];
    const total = Buffer.byteLength(image.dataUrl) + Buffer.byteLength(video.dataUrl);

    // 两个附件单独均可容纳；只有合计超限才应拒绝，避免测试被单附件超限误满足。
    expect(
      projectMessagesForMediaBudget([{ role: "user", content: [image] }], {
        maxMediaBytes: total - 1,
      }).omittedMediaCount,
    ).toBe(0);
    expect(
      projectMessagesForMediaBudget([{ role: "user", content: [video] }], {
        maxMediaBytes: total - 1,
      }).omittedMediaCount,
    ).toBe(0);
    expect(projectMessagesForMediaBudget(messages, { maxMediaBytes: total }).messages).toBe(
      messages,
    );
    expect(() => projectMessagesForMediaBudget(messages, { maxMediaBytes: total - 1 })).toThrow(
      expect.objectContaining({
        code: "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE",
        context: expect.objectContaining({
          maxMediaBytes: total - 1,
          protectedMediaBytes: total,
          totalMediaBytes: total,
        }),
      }),
    );
  });

  it("counts base64 expansion and the URL prefix against the default video budget", () => {
    const video = {
      type: "video" as const,
      mediaType: "video/mp4",
      dataUrl: `data:video/mp4;base64,${Buffer.alloc(30 * 1024 * 1024).toString("base64")}`,
    };
    expect(() => projectMessagesForMediaBudget([{ role: "user", content: [video] }])).toThrow(
      expect.objectContaining({ code: "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE" }),
    );
  });

  it.each([false, true])(
    "retains mixed history newest-first after protecting current media (video newest: %s)",
    (videoNewest) => {
      const image = imageBlock("old image", 20);
      const video = {
        type: "video" as const,
        mediaType: "video/mp4",
        dataUrl: "data:video/mp4;base64,AAAA",
      };
      const current = imageBlock("current", 4);
      const [older, newer] = videoNewest ? [image, video] : [video, image];
      const messages: ModelInputMessage[] = [
        { role: "tool", toolCallId: "old", content: [older] },
        { role: "user", content: [current] },
        { role: "tool", toolCallId: "new", content: [newer] },
      ];
      const original = structuredClone(messages);
      const budget = Buffer.byteLength(current.dataUrl) + Buffer.byteLength(newer.dataUrl);
      const result = projectMessagesForMediaBudget(messages, {
        maxMediaBytes: budget,
        latestRealUserMessageIndex: 1,
      });

      expect(result.omittedMediaCount).toBe(1);
      expect(result.projectedMediaBytes).toBe(budget);
      expect(result.totalMediaBytes).toBe(budget + Buffer.byteLength(older.dataUrl));
      expect(result.messages[0]!.content).toEqual([
        expect.objectContaining({ type: "text", text: expect.stringContaining("Media omitted") }),
      ]);
      expect(result.messages[1]!.content).toEqual([current]);
      expect(result.messages[2]!.content).toEqual([newer]);
      expect(messages).toEqual(original);
    },
  );

  it("protects current attachments before a newer tool video and excludes text-backed files", () => {
    const current = imageBlock("current", 4);
    const video = {
      type: "video" as const,
      mediaType: "video/mp4",
      dataUrl: "data:video/mp4;base64,AAAA",
    };
    const textFile = {
      type: "file" as const,
      mediaType: "text/plain",
      text: "file text",
      dataUrl: "data:text/plain;base64,dGV4dA==",
    };
    const result = projectMessagesForMediaBudget(
      [
        { role: "user", content: [current, textFile] },
        { role: "tool", toolCallId: "video", content: [video] },
      ],
      { maxMediaBytes: Buffer.byteLength(current.dataUrl), latestRealUserMessageIndex: 0 },
    );

    expect(result.messages[0]!.content).toEqual([current, textFile]);
    expect(result.omittedMediaCount).toBe(1);
    expect(result.messages[1]!.content).toEqual([expect.objectContaining({ type: "text" })]);
  });

  it("replaces video blocks with placeholders on retry like image blocks", () => {
    // video 与 image 同语义：retry 时媒体降占位；漏掉会让大体积视频打穿 retry 的媒体瘦身。
    const messages = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "video please" },
          {
            type: "video" as const,
            mediaType: "video/mp4",
            dataUrl: `data:video/mp4;base64,${"v".repeat(64)}`,
          },
        ],
      },
    ];

    const result = projectCompactMediaForRetry(messages);

    expect(result.replacedMediaCount).toBe(1);
    const content = result.messages[0]!.content;
    expect(Array.isArray(content) ? content[1] : undefined).toEqual({
      type: "text",
      text: "[video]",
    });
  });

  it("does not classify generic media payload wording as media-too-large", () => {
    expect(isModelMediaTooLargeError(new Error("media payload checksum failed"))).toBe(false);
    expect(isModelMediaTooLargeError(new Error("image payload is too large"))).toBe(true);
    expect(isModelMediaTooLargeError({ message: "document payload exceeds provider limit" })).toBe(
      true,
    );
  });

  it("retries compact summary requests with media placeholders after a media-too-large response", async () => {
    const requests: ModelInputMessage[][] = [];
    let compactAttempts = 0;
    const generateText = async (request: { messages: ModelInputMessage[] }) => {
      requests.push(request.messages);
      const requestText = requestTextBlocks(request.messages).join("\n");
      const isCompact = requestText.includes("create a detailed summary");
      if (isCompact) {
        compactAttempts++;
        if (compactAttempts === 1) {
          expect(requestImageBlocks(request.messages)).toHaveLength(1);
          throw Object.assign(new Error("media payload is too large"), {
            code: "media_too_large",
            type: "media_too_large",
          });
        }
      }
      return {
        finishReason: "stop",
        text: isCompact ? "<summary>Media compact summary.</summary>" : "ok",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    };
    const runtime = createTestAgentRuntime(
      createSessionId("runtime-compact-media-budget"),
      {
        mode: "plan",
        workingDirectory: "/tmp/zcode-runtime-compact-media-budget",
      },
      {
        artifactStore: createTestImageArtifactStore(),
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          generateText,
          async *streamText(request: { messages: ModelInputMessage[] }) {
            const result = await generateText(request);
            if (result.text) {
              yield { id: "compact-media-text", type: "text_start" };
              yield { id: "compact-media-text", text: result.text, type: "text_delta" };
              yield { id: "compact-media-text", type: "text_end" };
            }
            yield {
              finishReason: result.finishReason,
              type: "finish",
              usage: result.usage,
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("old screenshot", [
      { type: "image", path: "[image #1]", content: imageDataUrl(128) },
    ]);
    runtime["messageHistory"].addUser(
      [
        { type: "text", text: "old document attachment" },
        {
          type: "file",
          mediaType: "application/pdf",
          name: "requirements.pdf",
          dataUrl: "data:application/pdf;base64,AAAA",
        },
      ],
      { source: "real_user" },
    );
    await runtime.executeTurn("second turn");
    await runtime.executeTurn("/compact");

    const compactRequest = requests[2] ?? [];
    const retryCompactRequest = requests[3] ?? [];
    const retryCompactRequestText = requestTextBlocks(retryCompactRequest).join("\n");
    expect(requestImageBlocks(compactRequest)).toHaveLength(1);
    expect(requestImageBlocks(retryCompactRequest)).toHaveLength(0);
    expect(requestFileBlocks(compactRequest)).toHaveLength(1);
    expect(requestFileBlocks(retryCompactRequest)).toHaveLength(0);
    expect(retryCompactRequestText).toContain("[image]");
    expect(retryCompactRequestText).toContain("[document]");
    expect(retryCompactRequestText).not.toContain("Media omitted from provider request");
    expect(retryCompactRequestText).toContain("create a detailed summary");
  });

  it("textifies current user media for text-only models before applying media budget", async () => {
    const requests: ModelInputMessage[][] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("runtime-media-capability-text-only"),
      {
        mode: "plan",
        workingDirectory: "/tmp/zcode-runtime-media-capability-text-only",
      },
      {
        artifactStore: createTestImageArtifactStore(),
        eventStore: createTestSessionEventStore(),
        modelFactory: () =>
          createTestRuntimeModel({
            inputFormat: { supportsImage: false },
            async generateText(request) {
              requests.push(request.messages);
              return {
                finishReason: "stop",
                text: "ok",
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            },
          }),
      },
    );

    await runtime.executeTurn("describe [image #1]", [
      { type: "image", path: "[image #1]", content: imageDataUrl(5 * 1024 * 1024) },
    ]);

    expect(requestImageBlocks(requests[0] ?? [])).toHaveLength(0);
    expect(requestTextBlocks(requests[0] ?? []).join("\n")).toContain(
      "does not support image input",
    );
  });

  it("keeps current user media for models that support image input", async () => {
    const requests: ModelInputMessage[][] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("runtime-media-capability-unknown"),
      {
        mode: "plan",
        workingDirectory: "/tmp/zcode-runtime-media-capability-unknown",
      },
      {
        artifactStore: createTestImageArtifactStore(),
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText(request: { messages: ModelInputMessage[] }) {
            requests.push(request.messages);
            return {
              finishReason: "stop",
              text: "ok",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("describe [image #1]", [
      { type: "image", path: "[image #1]", content: imageDataUrl(128) },
    ]);

    expect(requestImageBlocks(requests[0] ?? [])).toHaveLength(1);
  });

  it("applies the shared 40 MiB budget to mixed runtime requests", async () => {
    const requests: ModelInputMessage[][] = [];
    const runtime = createTestAgentRuntime(
      createSessionId("runtime-media-budget"),
      {
        mode: "plan",
        workingDirectory: "/tmp/zcode-runtime-media-budget",
      },
      {
        artifactStore: createTestImageArtifactStore(),
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText(request: { messages: ModelInputMessage[] }) {
            requests.push(request.messages);
            return {
              finishReason: "stop",
              text: "ok",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never),
      },
    );

    await runtime.executeTurn("old screenshot", [
      { type: "image", path: "[image #1]", content: imageDataUrl(3 * 1024 * 1024) },
    ]);
    await runtime.executeTurn("current screenshot", [
      { type: "image", path: "[image #2]", content: imageDataUrl(2 * 1024 * 1024) },
    ]);

    const secondRequestImages = requestImageBlocks(requests[1] ?? []);
    const secondRequestText = requestTextBlocks(requests[1] ?? []).join("\n");
    expect(DEFAULT_MODEL_REQUEST_MEDIA_BUDGET_BYTES).toBe(40 * 1024 * 1024);
    expect(secondRequestImages.map((image) => image.source?.placeholder)).toEqual([
      "[image #1]",
      "[image #2]",
    ]);
    expect(secondRequestText).not.toContain("Media omitted from provider request");

    // 36MiB 编码视频单独合法，但与两张历史图片合计超过 40MiB；只裁剪最旧图片。
    const videoDataUrl = `data:video/mp4;base64,${Buffer.alloc(27 * 1024 * 1024).toString("base64")}`;
    await runtime.executeTurn("current video", [
      { type: "video", filename: "current.mp4", content: videoDataUrl },
    ]);
    const thirdRequest = requests[2] ?? [];
    const images = requestImageBlocks(thirdRequest);
    const videos = thirdRequest.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((block) => block.type === "video")
        : [],
    );
    expect(images.map((image) => image.source?.placeholder)).toEqual(["[image #2]"]);
    expect(videos.map((video) => video.dataUrl)).toEqual([videoDataUrl]);
    expect(
      Buffer.byteLength(videoDataUrl) + Buffer.byteLength(images[0]!.dataUrl),
    ).toBeLessThanOrEqual(DEFAULT_MODEL_REQUEST_MEDIA_BUDGET_BYTES);
    expect(requestTextBlocks(thirdRequest).join("\n")).toContain(
      "Media omitted from provider request",
    );
    expect(requestImageBlocks(requests[1] ?? [])).toHaveLength(2);
  });

  it("keeps the paired text when the adjacent image stays within budget", () => {
    const imageRefText =
      '{"image_ref":{"frame_id":"frame-keep","width":32,"height":32,"actionable":true}}';
    const smallImage = imageBlock("keep-frame", 32);
    const result = projectMessagesForMediaBudget(
      [
        {
          role: "tool",
          content: [smallImage, { type: "text", text: imageRefText }],
          toolCallId: "call_keep",
          toolName: "screenshot",
        },
        { role: "user", content: "latest" },
      ],
      { maxMediaBytes: 64 * 1024, latestRealUserMessageIndex: 1 },
    );

    expect(requestTextBlocks(result.messages).join("\n")).toContain("frame-keep");
    expect(requestImageBlocks(result.messages)).toHaveLength(1);
  });

  it("keeps a non-adjacent status text when its image is budget-omitted (SG-01)", () => {
    const statusText = "处理失败：超时";
    const captionText = "附截图供诊断";
    const result = projectMessagesForMediaBudget(
      [
        {
          role: "tool",
          content: [
            { type: "text", text: statusText },
            { type: "text", text: captionText },
            imageBlock("plain-diag", 4096),
          ],
          toolCallId: "call_plain",
          toolName: "plain_check",
        },
        { role: "user", content: [{ type: "text", text: "latest" }, imageBlock("current", 32)] },
      ],
      { maxMediaBytes: 64, latestRealUserMessageIndex: 1 },
    );

    const joined = requestTextBlocks(result.messages).join("\n");
    // 谓词化后：普通 caption 不是媒体凭证，不再随图移除（通用工具的媒体
    // 语义保持 pre-CUA 行为）；只有 producer 帧凭证才原子配对。
    expect(joined).toContain(statusText);
    expect(joined).toContain(captionText);
  });

  it("keeps plain-text-only tool results byte-identical under any budget pressure", () => {
    const result = projectMessagesForMediaBudget(
      [
        {
          role: "tool",
          content: [{ type: "text", text: "3 files changed" }],
          toolCallId: "call_text",
          toolName: "diff_summary",
        },
        { role: "user", content: "latest" },
      ],
      { maxMediaBytes: 0, latestRealUserMessageIndex: 1 },
    );

    expect(requestTextBlocks(result.messages).join("\n")).toContain("3 files changed");
  });
});

function imageBlock(placeholder: string, payloadBytes: number) {
  return {
    type: "image" as const,
    mediaType: "image/png",
    dataUrl: imageDataUrl(payloadBytes),
    source: {
      id: placeholder,
      kind: "inline" as const,
      mimeType: "image/png",
      placeholder,
    },
  };
}

function imageDataUrl(payloadBytes: number): string {
  return `data:image/png;base64,${"A".repeat(payloadBytes)}`;
}

function requestImageBlocks(messages: ModelInputMessage[]) {
  return messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "image") : [],
  );
}

function requestFileBlocks(messages: ModelInputMessage[]) {
  return messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "file") : [],
  );
}

function requestTextBlocks(messages: ModelInputMessage[]): string[] {
  return messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
      : [message.content],
  );
}

it("does not protect older media when the latest genuine user was projected to system", () => {
  const olderImage = imageBlock("old", 128);
  const result = projectMessagesForMediaBudget(
    [
      { role: "user", content: [olderImage] },
      { role: "assistant", content: "working" },
      { role: "system", content: "The user sent a new message while you were working:\nnew text" },
    ],
    { latestRealUserMessageIndex: 2, maxMediaBytes: 1 },
  );
  expect(result.omittedMediaCount).toBe(1);
});

it("honors explicit absence of a genuine user without guessing from provider user roles", () => {
  const result = projectMessagesForMediaBudget(
    [{ role: "user", content: [imageBlock("coordinator", 128)] }],
    { latestRealUserMessageIndex: -1, maxMediaBytes: 1 },
  );
  expect(result.omittedMediaCount).toBe(1);
});

describe("ZCodium image request policy", () => {
  const limits = { imageKb: 150, longestEdge: 1440, totalMb: 2, maxImages: 20, evictBatch: 19, evictAfterIdleSteps: 6 };
  const image = (id: string, length = 4) => ({
    role: "user" as const,
    content: [{ type: "image" as const, mediaType: "image/png", dataUrl: "data:image/png;base64," + "A".repeat(length), source: { id, kind: "resource" as const } }],
  });
  const images = (messages: ModelInputMessage[]) => messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((block) => block.type === "image") : [],
  );
  const processor = {
    resizeToFit: async () => { throw Error("unexpected resize"); },
    prepareForModel: async (request: import("@zcode/contracts").ImagePrepareForModelRequest) => ({
      data: request.data, mediaType: request.mediaType, compressed: false, originalSizeBytes: request.data.length,
      resized: false, strategy: "original" as const, transformedSizeBytes: request.data.length,
    }),
  };

  it("validates the full profile in both settings and the Host protocol", () => {
    expect(modelImagePolicySchema.parse(DEFAULT_MODEL_IMAGE_POLICY)).toEqual(limits);
    expect(modelImagePolicySchema.safeParse({ ...limits, maxImages: 14 }).success).toBe(false);
    expect(modelImagePolicySchema.safeParse({ ...limits, totalMb: 0.1 }).success).toBe(false);
    const oldHost = { nativeSearchEnhancementsEnabled: false };
    expect(zcodeSessionRuntimePreferencesResultSchema.parse(oldHost).modelImagePolicy).toBeUndefined();
    const payload = JSON.parse(JSON.stringify({ ...oldHost, modelImagePolicy: limits }));
    expect(zcodeSessionRuntimePreferencesResultSchema.parse(payload).modelImagePolicy).toEqual(limits);
    const legacy = { imageKb: 120, longestEdge: 1080, totalMb: 3.5, maxImages: 24, evictBatch: 10 };
    const stored = appSettingsSchema.parse({ modelImagePolicy: legacy });
    expect(stored.modelImagePolicy).toEqual({ ...legacy, evictAfterIdleSteps: 6 });
    expect(appSettingsPatchSchema.parse({ modelImagePolicy: legacy }).modelImagePolicy)
      .toEqual({ ...legacy, evictAfterIdleSteps: 6 });
    expect(zcodeSessionRuntimePreferencesResultSchema.parse({ ...oldHost, modelImagePolicy: legacy }).modelImagePolicy)
      .toEqual({ ...legacy, evictAfterIdleSteps: 6 });
    expect(appSettingsPatchSchema.parse({ modelImagePolicy: { ...legacy, evictAfterIdleSteps: 0 } }).modelImagePolicy)
      .toEqual({ ...legacy, evictAfterIdleSteps: 0 });
    for (const evictAfterIdleSteps of [-1, 1.5, 201]) {
      expect(modelImagePolicySchema.safeParse({ ...limits, evictAfterIdleSteps }).success).toBe(false);
    }
  });

  it("evicts nineteen oldest images on the twenty-first image and does not backfill", async () => {
    const state = new Map();
    const rows = Array.from({ length: 22 }, (_, i) => image(String(i)));
    const origins = rows.map((_, time) => ({ time }));
    const run = async (count: number, maxImages = 20) => {
      const request = await projectRequestImages(rows.slice(0, count), {
        policy: { ...limits, maxImages }, imageProcessor: processor,
        origins, state, latestRealUserMessageIndex: count - 1,
      });
      request.commit();
      return images(request.messages).map((block) => block.source?.id);
    };
    expect(await run(20)).toHaveLength(20);
    expect(await run(21)).toEqual(["19", "20"]);
    expect(await run(22, 40)).toEqual(["19", "20", "21"]);
    expect(images(rows)).toHaveLength(22);
  });

  it("uses the default two MB cap independently of the twenty-image limit", async () => {
    const rows = Array.from({ length: 14 }, (_, i) => image(String(i), 150_000));
    const options = { policy: limits, imageProcessor: processor };
    expect(images((await projectRequestImages(rows.slice(0, 13), options)).messages)).toHaveLength(13);
    expect(images((await projectRequestImages(rows, options)).messages).map((item) => item.source?.id))
      .toEqual(["13"]);
  });

  function idleRuntime(threshold = limits.evictAfterIdleSteps) {
    const sessionId = createSessionId("runtime-image-idle");
    let evictAfterIdleSteps = threshold;
    const send = vi.fn(async (_request: { messages: ModelInputMessage[] }) => ({
      text: "ok", finishReason: "stop" as const, usage: {},
    }));
    const model = createTestRuntimeModel({ generateText: send });
    const runtime = createTestAgentRuntime(sessionId, { modelStreaming: "off" }, {
      eventStore: createTestSessionEventStore(),
      imageProcessorPort: processor,
      resolveModelImagePolicy: async () => ({ ...limits, evictAfterIdleSteps }),
      modelFactory: () => model,
    }) as unknown as AgentRuntimeInternal;
    return {
      send,
      setThreshold(value: number) { evictAfterIdleSteps = value; },
      async invoke(messages: ModelInputMessage[], streamRecovery?: RunModelTextRequestOptions["streamRecovery"]) {
        await runtime.runModelTextRequest({
          model, messages, latestRealUserMessageIndex: 0, events: [], tools: [], streamRecovery,
          assistantMessageId: createMessageId(), traceContext: createRootTraceContext({ sessionId }),
        });
        return send.mock.lastCall?.[0].messages ?? [];
      },
    };
  }

  const toolImage = (id: string, uri = id): ModelInputMessage => ({
    role: "tool", toolName: "Read", toolCallId: id,
    content: [{ ...image(id).content[0]!, source: { kind: "resource", id, uri: "zcode-artifact://" + uri } }],
  });

  it("stops sending nineteen tool images only after six no-image steps; keeps the latest user image", async () => {
    const fixture = idleRuntime();
    const rows = [image("protected"), ...Array.from({ length: 19 }, (_, i) => toolImage("tool-" + i))];
    expect(images(await fixture.invoke(rows))).toHaveLength(20);
    for (let step = 0; step < 6; step++) expect(images(await fixture.invoke(rows))).toHaveLength(20);
    const trimmed = await fixture.invoke(rows);
    expect(images(trimmed).map((item) => item.source?.id)).toEqual(["protected"]);
    expect(requestTextBlocks(trimmed).join("\n")).toContain("Media omitted");
    expect(images(rows)).toHaveLength(20);

    fixture.setThreshold(0);
    expect(images(await fixture.invoke(rows)).map((item) => item.source?.id)).toEqual(["protected"]);
    const reread = [...rows, toolImage("reread", "tool-0")];
    for (let step = 0; step < 8; step++) {
      expect(images(await fixture.invoke(reread)).map((item) => item.source?.id))
        .toEqual(["protected", "reread"]);
    }
  });

  it("reuses the previous idle snapshot when Core retries a partial model stream", async () => {
    const fixture = idleRuntime(1);
    const rows = [image("protected"), toolImage("initial")];
    await fixture.invoke(rows);
    expect(images(await fixture.invoke(rows))).toHaveLength(2);
    expect(images(await fixture.invoke(rows, {
      attemptId: "fixture-attempt", retryNumber: 1, maxRetries: 3,
    }))).toHaveLength(2);
    expect(images(await fixture.invoke(rows))).toHaveLength(1);
  });

  it("resets the configured idle window on a reread but not on a rejected preflight", async () => {
    const fixture = idleRuntime(2);
    const rows = [image("protected"), toolImage("initial", "same")];
    await fixture.invoke(rows);
    await fixture.invoke(rows);
    await fixture.invoke(rows);
    const extended = [...rows, toolImage("reread", "same")];
    for (let step = 0; step < 3; step++) expect(images(await fixture.invoke(extended))).toHaveLength(3);

    const protectedTooMany: ModelInputMessage = { role: "user", content: Array.from({ length: 21 }, (_, i) => image(String(i)).content[0]!) };
    await expect(fixture.invoke([protectedTooMany, ...extended.slice(1)])).rejects.toMatchObject({
      code: "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE",
    });
    expect(fixture.send).toHaveBeenCalledTimes(6);
    expect(images(await fixture.invoke(extended)).map((item) => item.source?.id)).toEqual(["protected"]);
  });

  it("applies the image budget to the actual Responses increment, not to stored images", async () => {
    const model = { requestCapabilities: { responsesContinuationScope: "fixture" } };
    const owner = {} as Parameters<typeof runWithResponsesContinuation>[0];
    const invoke = (messages: ModelInputMessage[], maxImages: number, id: string) =>
      runWithResponsesContinuation(owner, {
        model, messages, latestRealUserMessageIndex: messages.length - 1,
      } as Parameters<typeof runWithResponsesContinuation>[1], async (request, continuation) => {
        const projection = await projectRequestImages(request.messages, {
          policy: { ...limits, maxImages, evictBatch: 1 },
          imageProcessor: processor,
          latestRealUserMessageIndex: request.latestRealUserMessageIndex,
        });
        expect(images(projection.messages).length).toBeLessThanOrEqual(maxImages);
        if (id === "resp_2") {
          expect(continuation?.previousResponseId).toBe("resp_1");
          expect(images(request.messages).map((item) => item.source?.id)).toEqual(["new"]);
          expect(request.latestRealUserMessageIndex).toBe(0);
        }
        continuation?.onResponseId(id);
        return { finishReason: "stop", text: "answer", usage: {} };
      });
    const assistant = { role: "assistant", content: "answer" } as const;
    const old = [image("old-1"), image("old-2")];
    await invoke(old, 2, "resp_1");
    const extended = [...old, assistant, image("new")];
    await invoke(extended, 1, "resp_2");
    const twoNewImages = { role: "user", content: [...images([image("excess-a")]), ...images([image("excess-b")])] } as const;
    await expect(invoke([...extended, assistant, { ...twoNewImages }], 1, "resp_never")).rejects.toBeDefined();
  });

  it("repeats batches when byte pressure requires it without removing video", async () => {
    const rows = Array.from({ length: 7 }, (_, i) => image(String(i), 33_332));
    const video = { role: "user" as const, content: [{
      type: "video" as const, mediaType: "video/mp4", dataUrl: "data:video/mp4;base64,AAAA",
    }] };
    const projection = await projectRequestImages([...rows, video], {
      policy: { ...limits, imageKb: 40, totalMb: 0.1, evictBatch: 2 }, imageProcessor: processor,
      latestRealUserMessageIndex: 6,
    });
    expect(images(projection.messages).map((block) => block.source?.id)).toEqual(["6"]);
    expect(projection.messages.at(-1)).toBe(video);
  });

  it("rejects current attachments before a request and leaves earlier projection reusable", async () => {
    const current = image("new");
    current.content.push(...image("new-2").content);
    const rows = [image("old"), current];
    const state = new Map();
    const options = { imageProcessor: processor, latestRealUserMessageIndex: 1, origins: [{ time: 1 }, { time: 2 }], state };
    await expect(projectRequestImages(rows, {
      ...options, policy: { ...limits, maxImages: 1, evictBatch: 1 },
    })).rejects.toMatchObject({ code: "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE" });
    const next = await projectRequestImages(rows, { ...options, policy: limits });
    expect(images(next.messages)).toHaveLength(3);
  });

  it("reads new settings on the next real request and keeps the batch out after later increases", async () => {
    let policy = { ...limits, maxImages: 2, evictBatch: 2 };
    const resolveModelImagePolicy = vi.fn(async () => policy);
    const requests: ModelInputMessage[][] = [];
    const runtime = createTestAgentRuntime(createSessionId("runtime-image-preferences"), { mode: "plan" }, {
      artifactStore: createTestImageArtifactStore(),
      eventStore: createTestSessionEventStore(),
      imageProcessorPort: processor,
      resolveModelImagePolicy,
      modelFactory: createTestModelFactory({
        async generateText(request) {
          requests.push(request.messages);
          return { text: "ok", finishReason: "stop", usage: {} };
        },
      }),
    });
    for (let i = 1; i <= 3; i++) {
      const path = "[image #" + i + "]";
      await runtime.executeTurn("describe " + path, [
        { type: "image", path, content: imageDataUrl(i * 4) },
      ]);
    }
    policy = { ...limits, imageKb: 90 };
    await runtime.executeTurn("continue");
    expect(requests.map((request) => images(request).map((image) => image.source?.placeholder)))
      .toEqual([["[image #1]"], ["[image #1]", "[image #2]"], ["[image #3]"], ["[image #3]"]]);
    expect(resolveModelImagePolicy).toHaveBeenCalledTimes(4);
    expect(requestTextBlocks(requests[3] ?? []).join("\n")).toContain("Media omitted");
  });

  it("rejects an oversized current WebP and only textifies it when historical", async () => {
    const oldWebp = { role: "user" as const, content: [{
      type: "image" as const, dataUrl: "data:image/webp;base64,AAAA", mediaType: "image/webp",
    }] };
    const prepareForModel = async (request: import("@zcode/contracts").ImagePrepareForModelRequest) => ({
      ...await processor.prepareForModel(request), width: 1600, height: 900,
    });
    const options = { policy: limits, imageProcessor: { ...processor, prepareForModel } };
    await expect(projectRequestImages([oldWebp], options))
      .rejects.toMatchObject({ code: "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE" });
    const older = await projectRequestImages([oldWebp, { role: "user", content: "next" }], options);
    expect(images(older.messages)).toHaveLength(0);
    expect(requestTextBlocks(older.messages).join("\n")).toContain("Media omitted");
    expect(images([oldWebp])).toHaveLength(1);
  });

  it("prepares tool images on a copy using the configured single-image caps", async () => {
    const original = image("read", 256);
    const read = { ...original, role: "tool" as const };
    const prepareForModel = vi.fn(async (request: import("@zcode/contracts").ImagePrepareForModelRequest) => ({
      data: Buffer.from("jpg"), mediaType: "image/jpeg", compressed: true, originalSizeBytes: request.data.length,
      resized: true, strategy: "jpeg-quality" as const, transformedSizeBytes: 3,
    }));
    const result = await projectRequestImages([read], {
      policy: { ...limits, imageKb: 1 }, imageProcessor: { ...processor, prepareForModel },
    });
    expect(prepareForModel).toHaveBeenCalledWith(expect.objectContaining({
      maxBase64Bytes: 1000, maxRawBytes: 750, maxDimension: 1440,
    }), expect.anything());
    expect(images(result.messages)[0]?.dataUrl).toBe("data:image/jpeg;base64,anBn");
    expect(read.content[0]?.mediaType).toBe("image/png");
  });
});

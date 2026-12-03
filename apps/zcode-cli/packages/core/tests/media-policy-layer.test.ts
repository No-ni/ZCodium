import { describe, expect, it, vi } from "vitest";
import type { ImagePrepareForModelRequest, ModelInputMessage } from "@zcode/contracts";
import { runWithModelInvocationContext } from "@zcode/contracts";
import {
  markMediaPolicySettled,
  withMediaPolicyLayer,
} from "../src/runtime/helpers/media-budget.js";
import { createTestRuntimeModel } from "./test-runtime-model.js";

// 句柄层投影网是图片策略的单闸门：turn/compact/目标验证在自己边界投影并打标记后放行，
// 其余一切调用由网按辅助语义投影。这里锁定「没有逐调用退出口」「外层优先」「无图零开销」
// 「无 resolver 仍保能力 + 40 MiB 兜底且不读 Host」四条硬规则，以及 bind/流式迭代器边界不丢网。
describe("media policy single gate layer", () => {
  const policy = {
    imageKb: 1,
    longestEdge: 1440,
    totalMb: 2,
    maxImages: 20,
    evictBatch: 19,
    evictAfterIdleSteps: 6,
  };
  const processor = {
    resizeToFit: async () => {
      throw Error("unexpected resize");
    },
    prepareForModel: async (request: ImagePrepareForModelRequest) => ({
      data: Buffer.from("jpg"),
      mediaType: "image/jpeg",
      compressed: true,
      originalSizeBytes: request.data.length,
      resized: true,
      strategy: "jpeg-quality" as const,
      transformedSizeBytes: 3,
    }),
  };
  const oversizedImage = (id: string): ModelInputMessage => ({
    role: "user",
    content: [
      {
        type: "image",
        mediaType: "image/png",
        dataUrl: "data:image/png;base64," + "A".repeat(2000),
        source: { id, kind: "resource" },
      },
    ],
  });
  const images = (messages: ModelInputMessage[]) =>
    messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((block) => block.type === "image")
        : [],
    );
  const createModel = (requests: ModelInputMessage[][]) =>
    createTestRuntimeModel({
      async generateText(request) {
        requests.push(request.messages);
        return { text: "ok", finishReason: "stop", usage: {} };
      },
    });

  it("keeps the capability and budget baseline when the runtime has no policy resolver", async () => {
    const requests: ModelInputMessage[][] = [];
    // 旧 Host / 独立 CLI 没接策略 resolver，但能力投影 + 40 MiB 兜底必须保留：
    // 网不得因为缺 resolver 就整层退出，否则 memory 提取/dream 会直发模型不支持的媒体。
    const textOnly = createTestRuntimeModel({
      inputFormat: { supportsImage: false, supportsVideo: false },
      async generateText(request) {
        requests.push(request.messages);
        return { text: "ok", finishReason: "stop", usage: {} };
      },
    });
    const wrapped = withMediaPolicyLayer(textOnly, {});
    expect(wrapped).not.toBe(textOnly);
    await wrapped.generateText({ messages: [oversizedImage("no-resolver")] } as never);
    expect(images(requests[0]!)).toHaveLength(0);

    // 支持图片的 runtime 缺 resolver 时不整形、不淘汰，只保留能力 + 预算兜底，且不读 Host。
    const capableRequests: ModelInputMessage[][] = [];
    const capable = createModel(capableRequests);
    await withMediaPolicyLayer(capable, { imageProcessorPort: processor }).generateText({
      messages: [oversizedImage("capable")],
    } as never);
    expect(images(capableRequests[0]!)).toHaveLength(1);
  });

  it("keeps the 40 MiB fallback for historical media but still protects the latest user media", async () => {
    const overBudget = "data:image/png;base64," + "A".repeat(40 * 1024 * 1024);
    const requests: ModelInputMessage[][] = [];
    const capable = createModel(requests);
    const model = withMediaPolicyLayer(capable, {});

    // 无 resolver 的辅助请求：历史媒体超过 40 MiB 时被 40 MiB 兜底置换。
    await model.generateText({
      messages: [
        { role: "user", content: [{ type: "image", mediaType: "image/png", dataUrl: overBudget }] },
        { role: "user", content: "plain text" },
      ],
    });
    expect(images(requests[0] ?? [])).toHaveLength(0);

    // 最新真实用户附件自身超过 40 MiB 时仍按附件预算错误拒绝，不静默占位。
    await expect(
      model.generateText({
        messages: [{ role: "user", content: [{ type: "image", mediaType: "image/png", dataUrl: overBudget }] }],
      }),
    ).rejects.toMatchObject({ code: "MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE" });
  });

  it("projects an auxiliary request that no call site projected itself", async () => {
    const requests: ModelInputMessage[][] = [];
    const resolveModelImagePolicy = vi.fn(async () => policy);
    const model = withMediaPolicyLayer(createModel(requests), {
      imageProcessorPort: processor,
      resolveModelImagePolicy,
    });

    await model.generateText({ messages: [oversizedImage("read")] });

    expect(resolveModelImagePolicy).toHaveBeenCalledTimes(1);
    expect(images(requests[0] ?? [])[0]?.dataUrl).toBe("data:image/jpeg;base64,anBn");
  });

  it("does not read Host settings for a text-only request", async () => {
    const requests: ModelInputMessage[][] = [];
    const resolveModelImagePolicy = vi.fn(async () => policy);
    const model = withMediaPolicyLayer(createModel(requests), {
      imageProcessorPort: processor,
      resolveModelImagePolicy,
    });

    await model.generateText({ messages: [{ role: "user", content: "plain text" }] });

    expect(resolveModelImagePolicy).not.toHaveBeenCalled();
    expect(requests[0]).toEqual([{ role: "user", content: "plain text" }]);
  });

  it("lets a boundary that already projected and committed pass through", async () => {
    const requests: ModelInputMessage[][] = [];
    const resolveModelImagePolicy = vi.fn(async () => policy);
    const model = withMediaPolicyLayer(createModel(requests), {
      imageProcessorPort: processor,
      resolveModelImagePolicy,
    });
    const messages = [oversizedImage("turn")];

    await runWithModelInvocationContext(markMediaPolicySettled({}, messages), () =>
      model.generateText({ messages }),
    );

    expect(resolveModelImagePolicy).not.toHaveBeenCalled();
    expect(requests[0]).toBe(messages);
  });

  it("binds the settled marker to the final messages, not the request object shallow copy", async () => {
    const requests: ModelInputMessage[][] = [];
    const resolveModelImagePolicy = vi.fn(async () => policy);
    const model = withMediaPolicyLayer(createModel(requests), {
      imageProcessorPort: processor,
      resolveModelImagePolicy,
    });
    const messages = [oversizedImage("off-peak")];

    // off-peak 换票浅拷贝请求但仍引用同一 messages，不能按 ModelRequest 身份判定。
    await runWithModelInvocationContext(markMediaPolicySettled({}, messages), () =>
      model.generateText({ messages, abortSignal: new AbortController().signal }),
    );

    expect(resolveModelImagePolicy).not.toHaveBeenCalled();
    expect(requests[0]).toBe(messages);
  });

  it("still projects a different image input nested inside an already settled context", async () => {
    const requests: ModelInputMessage[][] = [];
    const resolveModelImagePolicy = vi.fn(async () => policy);
    const model = withMediaPolicyLayer(createModel(requests), {
      imageProcessorPort: processor,
      resolveModelImagePolicy,
    });
    const outerMessages = [oversizedImage("outer")];
    const nestedMessages = [oversizedImage("nested")];

    await runWithModelInvocationContext(markMediaPolicySettled({}, outerMessages), () =>
      model.generateText({ messages: nestedMessages }),
    );

    expect(resolveModelImagePolicy).toHaveBeenCalledTimes(1);
    expect(images(requests[0] ?? [])[0]?.dataUrl).toBe("data:image/jpeg;base64,anBn");
  });

  it("keeps the gate after bind()", async () => {
    const requests: ModelInputMessage[][] = [];
    const resolveModelImagePolicy = vi.fn(async () => policy);
    const model = withMediaPolicyLayer(createModel(requests), {
      imageProcessorPort: processor,
      resolveModelImagePolicy,
    });

    await model.bind({ maxOutputTokens: 1024 }).generateText({
      messages: [oversizedImage("bound")],
    });

    expect(resolveModelImagePolicy).toHaveBeenCalledTimes(1);
    expect(images(requests[0] ?? [])[0]?.dataUrl).toBe("data:image/jpeg;base64,anBn");
  });

  it("projects a streamed request and keeps the gate across iterator next()", async () => {
    const requests: ModelInputMessage[][] = [];
    const resolveModelImagePolicy = vi.fn(async () => policy);
    const model = withMediaPolicyLayer(createModel(requests), {
      imageProcessorPort: processor,
      resolveModelImagePolicy,
    });

    const events = [];
    for await (const event of model.streamText({ messages: [oversizedImage("stream")] })) {
      events.push(event);
    }

    expect(resolveModelImagePolicy).toHaveBeenCalledTimes(1);
    expect(images(requests[0] ?? [])[0]?.dataUrl).toBe("data:image/jpeg;base64,anBn");
    expect(events.some((event) => event.type === "finish")).toBe(true);
  });

  it("prefers the outer runtime: an inherited parent handle is not projected twice", async () => {
    const requests: ModelInputMessage[][] = [];
    const parentResolver = vi.fn(async () => ({ ...policy, imageKb: 5000 }));
    const childResolver = vi.fn(async () => policy);
    const parent = withMediaPolicyLayer(createModel(requests), {
      imageProcessorPort: processor,
      resolveModelImagePolicy: parentResolver,
    });
    // 子代理继承父句柄时子的网在外层：子的 resolver 生效，父的内层网见标记放行。
    const child = withMediaPolicyLayer(parent, {
      imageProcessorPort: processor,
      resolveModelImagePolicy: childResolver,
    });

    await child.generateText({ messages: [oversizedImage("child")] });

    expect(childResolver).toHaveBeenCalledTimes(1);
    expect(parentResolver).not.toHaveBeenCalled();
    expect(images(requests[0] ?? [])[0]?.dataUrl).toBe("data:image/jpeg;base64,anBn");
  });

  it("uses auxiliary semantics: no per-step eviction and no shared step state", async () => {
    const requests: ModelInputMessage[][] = [];
    const resolveModelImagePolicy = vi.fn(async () => ({ ...policy, imageKb: 5000 }));
    const model = withMediaPolicyLayer(createModel(requests), {
      imageProcessorPort: processor,
      resolveModelImagePolicy,
    });

    // 连续无新图请求不得触发按步淘汰：辅助语义无状态，也不写主对话淘汰状态。
    for (let step = 0; step < 8; step += 1) {
      await model.generateText({ messages: [oversizedImage("same")] });
    }

    expect(requests).toHaveLength(8);
    for (const messages of requests) {
      expect(images(messages)).toHaveLength(1);
    }
  });
});
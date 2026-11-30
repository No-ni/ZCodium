import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import {
  createMessageId,
  createProjectId,
  createRootTraceContext,
  createSessionId,
  type ImageProcessorPort,
  type ModelImageContentBlock,
  type ModelInputMessage,
  type SessionStorePort,
} from "@zcode/contracts";
import {
  DEFAULT_MODEL_IMAGE_POLICY,
  MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE,
} from "@zcode/shared";
import { readModelRequestRecords } from "@zcode/shared/model-request-records/node";
import { describe, expect, it, vi } from "vitest";
import type { AgentRuntimeInternal } from "../../core/src/runtime/internal.js";
import { createTestAgentRuntime } from "../../core/tests/test-agent-runtime.js";
import { createTestSessionEventStore } from "../../core/tests/test-event-store.js";
import { createSqliteSessionStore } from "../src/storage/session-store.js";
import { TestAiSdkModelAdapter, TestProviderConfigFixture } from "./test-provider-config.js";

const PROVIDER_ID = "recorded-responses";
const MODEL_ID = "fixture-model";
const READ_TOOL = {
  name: "Read",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
} as const;
const PREVIOUS_ID_ERROR = {
  code: "previous_response_not_found",
  message: "fixture: expired response",
};
const HISTORY_PICTURE = "YQ==";
const SECOND_HISTORY_PICTURE = "YmI=";
const TOOL_PICTURE = "Y2Nj";
const CURRENT_PICTURE = "ZGRkZA==";
const ANSWER = "fixture answer";
const officialBase = "https://api.openai.com/v1";
const autoCompressionBase = "https://www.didudidu.asia/v1";

function image(data: string): ModelImageContentBlock {
  return { type: "image", mediaType: "image/png", dataUrl: `data:image/png;base64,${data}` };
}

function user(text: string, ...pictures: string[]): ModelInputMessage {
  return { role: "user", content: [{ type: "text", text }, ...pictures.map(image)] };
}

function created(id: string) {
  return { type: "response.created", response: { id, created_at: 1, model: MODEL_ID } };
}

function responseUsage(cachedTokens?: number) {
  return {
    input_tokens: 7,
    output_tokens: 3,
    ...(cachedTokens === undefined ? {} : { input_tokens_details: { cached_tokens: cachedTokens } }),
  };
}

const finished = {
  type: "response.completed",
  response: { usage: responseUsage() },
};
const toolAdded = {
  type: "response.output_item.added",
  output_index: 0,
  item: {
    type: "function_call",
    id: "fc_fixture",
    call_id: "call_fixture",
    name: "Read",
    arguments: "",
  },
};
const toolDelta = {
  type: "response.function_call_arguments.delta",
  item_id: "fc_fixture",
  output_index: 0,
  delta: '{"path":"fixture.txt"}',
};
const toolDone = {
  type: "response.output_item.done",
  output_index: 0,
  item: { ...toolAdded.item, arguments: toolDelta.delta, status: "completed" },
};
const expired = { type: "response.failed", response: { error: PREVIOUS_ID_ERROR } };

function sse(...frames: object[]) {
  // 单次 transport read 可以同时包含输出和错误；不能指望 SDK 已消费完前面的帧。
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function completedStream(id: string, cachedTokens?: number) {
  return sse(
    created(id),
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_text" },
    },
    { type: "response.output_text.delta", item_id: "msg_text", delta: ANSWER },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "message", id: "msg_text" },
    },
    { ...finished, response: { usage: responseUsage(cachedTokens) } },
  );
}

// Runtime 忽略旧的非流式偏好；替身必须按实际出站协议返回 SSE，而不是成功 JSON。
function completedChatStream() {
  const chunk = { id: "chat_fixture", object: "chat.completion.chunk", created: 1, model: MODEL_ID };
  return sse(
    { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: ANSWER }, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...chunk, choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
  );
}

function completedMessagesStream() {
  const frames = [
    {
      type: "message_start",
      message: {
        id: "msg_fixture", type: "message", role: "assistant", model: MODEL_ID, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  const payload = frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

interface WireRequest {
  encoding: string | null;
  redirect?: RequestRedirect;
  pathname: string;
  plaintext: string;
  bytes: number;
  body: {
    store?: boolean;
    previous_response_id?: string;
    prompt_cache_key?: string;
    input?: unknown[];
  };
}

type Reply = (request: WireRequest) => Response;
type FixtureProviderKind = "openai" | "openai-compatible" | "anthropic";
interface FixtureOptions {
  baseURL: string;
  streaming?: boolean;
  chat?: boolean;
  responsesStateful?: boolean;
}

async function withResponsesFixture(
  options: FixtureOptions,
  run: (fixture: ReturnType<typeof responsesFixture>, dir: string) => Promise<void>,
): Promise<void> {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const cache = join(root, ".cache");
  expect(await realpath(dirname(cache))).toBe(dirname(cache));
  await mkdir(cache, { recursive: true });
  expect((await lstat(cache)).isSymbolicLink()).toBe(false);
  expect(await realpath(cache)).toBe(cache);
  const dir = await mkdtemp(join(cache, "responses-request-records-"));
  const fixture = responsesFixture(dir, options);
  try {
    await run(fixture, dir);
  } finally {
    // 只删除本用例刚创建的工作树内目录，不触碰其他会话记录。
    if (dirname(await realpath(dir)) === cache) await rm(dir, { recursive: true, force: true });
  }
}

function responsesFixture(
  dir: string,
  options: FixtureOptions,
) {
  const sessionId = createSessionId("sess_recorded_responses_fixture");
  const debugDir = join(dir, "rollout");
  const wire: WireRequest[] = [];
  const replies: Reply[] = [];
  const paths = new Set<string>();
  const transport: typeof fetch = async (url, init) => {
    const { pathname } = new URL(String(url));
    expect(paths.has(pathname)).toBe(true);
    const encoding = new Headers(init?.headers).get("content-encoding");
    const encoded =
      typeof init?.body === "string"
        ? Buffer.from(init.body)
        : Buffer.from(init?.body as ArrayBuffer);
    const plaintext = (encoding === "zstd" ? zstdDecompressSync(encoded) : encoded).toString(
      "utf8",
    );
    const request = { encoding, pathname, redirect: init?.redirect, plaintext, bytes: encoded.byteLength, body: JSON.parse(plaintext) };
    expect(request.body.stream).toBe(true);
    wire.push(request);
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected fixture request");
    return reply(request);
  };
  function modelFor(kind: FixtureProviderKind, baseURL = options.baseURL, apiKey = "fixture-only-key", responsesStateful?: boolean) {
    const endpoints = { openai: "/v1/responses", "openai-compatible": "/v1/chat/completions", anthropic: "/v1/messages" };
    paths.add(endpoints[kind]);
    const providerId = kind === "openai" ? PROVIDER_ID : `recorded-${kind}`;
    const registry = new TestProviderConfigFixture({
      providers: { [providerId]: { kind, baseURL, apiKey, responsesStateful } },
    });
    return new TestAiSdkModelAdapter({ registry, debugDir, env: {}, transport, retry: { maxAttempts: 1 } })
      .createModel({ providerId, modelId: MODEL_ID, providerName: "Responses fixture" });
  }
  const model = modelFor(options.chat ? "openai-compatible" : "openai", options.baseURL, undefined, options.responsesStateful);
  let maxImages = 2;
  let evictAfterIdleSteps = DEFAULT_MODEL_IMAGE_POLICY.evictAfterIdleSteps;
  const prepareForModel = vi.fn<ImageProcessorPort["prepareForModel"]>(
    async ({ data, mediaType }) => ({
      data,
      mediaType,
      compressed: false,
      strategy: "original",
      resized: false,
      originalSizeBytes: data.length,
      transformedSizeBytes: data.length,
    }),
  );
  const createRuntime = (sessionStore?: SessionStorePort) => createTestAgentRuntime(
    sessionId,
    {
      workingDirectory: dir,
      modelStreaming: options.streaming ? "on" : "off",
    },
    {
      modelFactory: () => model,
      sessionStore,
      resolveModelImagePolicy: async () => ({
        ...DEFAULT_MODEL_IMAGE_POLICY,
        maxImages,
        evictBatch: 1,
        evictAfterIdleSteps,
      }),
      eventStore: createTestSessionEventStore(),
      imageProcessorPort: { prepareForModel, resizeToFit: vi.fn() },
    },
  ) as unknown as AgentRuntimeInternal;
  let runtime = createRuntime();
  return {
    modelFor,
    reopen(sessionStore: SessionStorePort) { runtime = createRuntime(sessionStore); },
    wire,
    replies,
    prepareForModel,
    sessionId,
    setMaxImages(value: number) {
      maxImages = value;
    },
    setIdleSteps(value: number) {
      evictAfterIdleSteps = value;
    },
    invoke(messages: ModelInputMessage[], selected = model) {
      return runtime.runModelTextRequest({
        model: selected,
        messages,
        latestRealUserMessageIndex: messages.findLastIndex((message) => message.role === "user"),
        events: [],
        tools: [READ_TOOL],
        assistantMessageId: createMessageId(),
        traceContext: createRootTraceContext({ sessionId }),
      });
    },
    readRecords(count: number) {
      return vi.waitFor(async () => {
        const page = await readModelRequestRecords(dir, sessionId);
        expect(page.summary.requests).toBe(count);
        return page;
      });
    },
    async readRawRecords() {
      const files = (await readdir(debugDir)).filter((name) =>
        name.startsWith("model-requests-v1-"),
      );
      expect(files).toHaveLength(1);
      return readFile(join(debugDir, files[0]!), "utf8");
    },
    readUnrelatedSession() {
      return readModelRequestRecords(dir, "sess_unrelated_fixture");
    },
  };
}

describe("Responses Runtime → SDK → transport → request records", () => {
  it.each([true, false])("keeps explicit zero and unreported cache reads distinct (legacy streaming preference=%s)", async (streaming) => {
    await withResponsesFixture({ baseURL: officialBase, responsesStateful: true, streaming }, async (fixture) => {
      for (const [index, cacheRead] of [4, 0, undefined].entries()) {
        fixture.replies.push(() => completedStream(`resp_cache_${index}`, cacheRead));
        const result = await fixture.invoke([user("fixture cache")]);
        expect(result.usage).toMatchObject({ inputTokens: 7, cacheReadTokens: cacheRead ?? 0 });
        const page = await fixture.readRecords(index + 1);
        const matching = page.records.filter((row) => row.cacheHitRate === (cacheRead === undefined ? undefined : cacheRead / 7));
        expect(matching).toHaveLength(1);
        expect(matching[0]?.outcome).toBe("ok");
      }
    });
  });

  it("retains the session downgrade across Chat, Messages, endpoint and key changes, with no redirect relaxation", async () => {
    await withResponsesFixture({ baseURL: officialBase, responsesStateful: true }, async (fixture, dir) => {
      const chat = fixture.modelFor("openai-compatible");
      const messages = fixture.modelFor("anthropic");
      const updated = fixture.modelFor("openai", "https://updated.invalid/v1", "fixture-replaced-key", true);
      const optedOut = fixture.modelFor("openai", "https://updated.invalid/v1", "fixture-replaced-key", false);
      fixture.replies.push(
        () => completedStream("resp_seed"),
        () => Response.json({ error: { code: "session_cannot_continue", message: "fixture" } }, { status: 400 }),
        () => completedStream("resp_fallback"),
        completedChatStream,
        completedMessagesStream,
        () => completedStream("resp_opted_out"),
        () => completedStream("resp_updated_read_unavailable"),
        () => completedStream("resp_updated"),
      );
      const first = user("fixture history");
      const history = [first, { role: "assistant", content: ANSWER } as const, user("fixture follow-up")];
      const toolCall = { id: "call_fixture", name: "Read", input: { path: "fixture.txt" } };
      const protocolHistory: ModelInputMessage[] = [
        ...history,
        { role: "assistant", content: "", toolCalls: [toolCall] },
        { role: "tool", toolCallId: toolCall.id, toolName: toolCall.name, content: "fixture result" },
        user("fixture question after tool"),
      ];
      const dbPath = join(dir, "responses-test.sqlite");
      const store = await createSqliteSessionStore({ dbPath });
      try {
        const session = await store.createSession({
          id: fixture.sessionId, projectID: createProjectId("recorded-responses"), directory: dir,
          slug: "recorded-responses", title: "fixture", version: "test",
        });
        fixture.reopen(store);
        const save = vi.spyOn(store, "saveSessionEntry").mockRejectedValueOnce(new Error("fixture storage unavailable"));
        await fixture.invoke([first]);
        await expect(fixture.invoke(history)).resolves.toMatchObject({ text: ANSWER });
        expect(save).toHaveBeenCalledTimes(1);
        expect(await store.sessionEntries({ sessionID: fixture.sessionId })).toEqual([]);
        await expect(fixture.invoke(protocolHistory, chat)).resolves.toMatchObject({ text: ANSWER });
        expect(save).toHaveBeenCalledTimes(2);
        expect(await store.sessionEntries({ sessionID: fixture.sessionId })).toEqual([
          expect.objectContaining({ type: "runtime/responses_stateless", data: true }),
        ]);
        expect((await store.getSession(fixture.sessionId))?.time.updated).toBe(session.time.updated);
      } finally {
        store.close();
      }
      const reopened = await createSqliteSessionStore({ dbPath });
      try {
        const read = vi.spyOn(reopened, "sessionEntries").mockRejectedValueOnce(new Error("fixture storage read unavailable"));
        fixture.reopen(reopened);
        await expect(fixture.invoke(protocolHistory, messages)).resolves.toMatchObject({ text: ANSWER });
        await fixture.invoke(history, optedOut);
        expect(read).not.toHaveBeenCalled();
        await fixture.invoke(history, updated);
        await fixture.invoke(history, updated);
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        reopened.close();
      }

      expect(fixture.wire.map(({ pathname }) => pathname)).toEqual([
        "/v1/responses", "/v1/responses", "/v1/responses", "/v1/chat/completions", "/v1/messages",
        "/v1/responses", "/v1/responses", "/v1/responses",
      ]);
      const [, rejected, fallback, chatWire, messagesWire, optOutWire, ...updatedWires] = fixture.wire;
      expect(rejected?.body.previous_response_id).toBe("resp_seed");
      for (const request of [fallback, ...updatedWires]) {
        expect(request?.redirect).toBe("error");
        expect(request?.body.store).toBe(false);
        expect(request?.body).not.toHaveProperty("previous_response_id");
        expect(request?.plaintext).toContain("fixture history");
      }
      expect(optOutWire?.body.store).toBe(false);
      for (const request of [chatWire, messagesWire]) {
        expect(request?.body).toHaveProperty("messages");
        expect(request?.body).not.toHaveProperty("store");
        expect(request?.body).not.toHaveProperty("previous_response_id");
      }
      expect(chatWire?.body.prompt_cache_key).toEqual(expect.any(String));
      expect(chatWire?.plaintext).toContain('"role":"tool"');
      expect(messagesWire?.plaintext).toContain('"type":"tool_result"');
      expect(messagesWire?.body).not.toHaveProperty("prompt_cache_key");
      expect(messagesWire?.plaintext).toContain('"cache_control"');
    });
  });

  it("counts a Responses fallback as one idle step and records the eventual full-payload reduction", async () => {
    await withResponsesFixture({ baseURL: officialBase, responsesStateful: true }, async (fixture) => {
      fixture.setIdleSteps(2);
      const rejectId = () => Response.json({ error: PREVIOUS_ID_ERROR }, { status: 404 });
      fixture.replies.push(
        () => completedStream("resp_idle_0"),
        () => completedStream("resp_idle_1"),
        rejectId, () => completedStream("resp_idle_2"),
        rejectId, () => completedStream("resp_idle_3"),
      );
      const pixels = Buffer.alloc(12_000, 0x61).toString("base64");
      const messages = [user("fixture first image", pixels)];
      await fixture.invoke(messages.slice());
      for (let step = 1; step <= 3; step++) {
        messages.push({ role: "assistant", content: ANSWER }, user("fixture idle step " + step));
        await expect(fixture.invoke(messages.slice())).resolves.toMatchObject({ text: ANSWER });
      }
      expect(fixture.wire.map(({ body }) => body.previous_response_id)).toEqual([
        undefined, "resp_idle_0", "resp_idle_1", undefined, "resp_idle_2", undefined,
      ]);
      const dataUrl = image(pixels).dataUrl;
      expect(fixture.wire.map(({ plaintext }) => plaintext.includes(dataUrl)))
        .toEqual([true, false, false, true, false, false]);
      const before = fixture.wire[3]!;
      const after = fixture.wire[5]!;
      expect(after.plaintext).toContain("Media omitted");
      expect(after.bytes).toBeLessThan(before.bytes);
      const page = await fixture.readRecords(6);
      expect(page.records.find((row) => row.sentBytes === before.bytes)).toMatchObject({ imageCount: 1 });
      expect(page.records.find((row) => row.sentBytes === after.bytes)).toMatchObject({ imageCount: 0 });
    });
  });

  it.each(["http", "sse"] as const)(
    "records the tool-image increment and the %s fallback against the actual image budget",
    async (failure) => {
      await withResponsesFixture({ baseURL: officialBase, responsesStateful: true, streaming: true }, async (fixture) => {
        fixture.replies.push(
          () => sse(created("resp_tool"), toolAdded, toolDelta, toolDone, finished),
          () => completedStream("resp_tool_result", 1),
          () =>
            failure === "http"
              ? Response.json({ error: PREVIOUS_ID_ERROR }, { status: 404 })
              : sse(created("resp_rejected"), expired),
          () => completedStream("resp_fallback", 5),
        );
        const seed = user("fixture upload", HISTORY_PICTURE, SECOND_HISTORY_PICTURE);
        const first = await fixture.invoke([seed]);
        expect(first.toolCalls).toHaveLength(1);
        expect(first.text).toBe("");
        const tool: ModelInputMessage = {
          role: "tool",
          toolCallId: "call_fixture",
          toolName: "Read",
          content: [image(TOOL_PICTURE)],
        };
        const history: ModelInputMessage[] = [
          seed,
          { role: "assistant", content: "", toolCalls: first.toolCalls },
          tool,
        ];
        fixture.setMaxImages(1);
        await expect(fixture.invoke(history)).resolves.toMatchObject({ text: ANSWER });
        expect(fixture.prepareForModel).toHaveBeenCalledTimes(3); // 历史两张不重新压缩。
        const nextHistory: ModelInputMessage[] = [
          ...history,
          { role: "assistant", content: ANSWER },
          user("fixture next", CURRENT_PICTURE),
        ];
        await expect(fixture.invoke(nextHistory)).resolves.toMatchObject({ text: ANSWER });
        await expect(
          fixture.invoke([
            ...nextHistory,
            { role: "assistant", content: ANSWER },
            user("fixture oversized increment", HISTORY_PICTURE, SECOND_HISTORY_PICTURE),
          ]),
        ).rejects.toMatchObject({ code: MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE });

        const [initial, increment, rejected, rebuilt] = fixture.wire;
        expect(fixture.wire).toHaveLength(4);
        expect(initial!.body).toMatchObject({ store: true, prompt_cache_key: expect.any(String) });
        expect(increment!.body).toMatchObject({
          previous_response_id: "resp_tool",
          input: [
            expect.objectContaining({
              type: "function_call_output",
              call_id: "call_fixture",
              output: [
                expect.objectContaining({
                  type: "input_image",
                  image_url: image(TOOL_PICTURE).dataUrl,
                }),
              ],
            }),
          ],
        });
        expect(rejected!.body.previous_response_id).toBe("resp_tool_result");
        expect(rebuilt!.body).not.toHaveProperty("previous_response_id");
        expect(rebuilt!.plaintext).toContain("fixture upload");
        expect(rebuilt!.plaintext).toContain(image(CURRENT_PICTURE).dataUrl);
        for (const data of [HISTORY_PICTURE, SECOND_HISTORY_PICTURE, TOOL_PICTURE]) {
          expect(rebuilt!.plaintext).not.toContain(image(data).dataUrl);
        }
        expect(fixture.wire.map(({ body }) => body.prompt_cache_key)).toEqual(
          Array(4).fill(initial!.body.prompt_cache_key),
        );

        const page = await fixture.readRecords(4);
        expect(page.summary).toMatchObject({ requests: 4, retries: 1, savedBytes: 0 });
        expect(page.summary.sentBytes).toBe(
          fixture.wire.reduce((total, request) => total + request.bytes, 0),
        );
        expect(page.records).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              httpStatus: 200,
              outcome: "ok",
              retry: false,
              imageCount: 2,
              imageBytes: 8,
              firstTextMs: expect.any(Number),
              sentBytes: initial!.bytes,
            }),
            expect.objectContaining({
              httpStatus: 200,
              outcome: "ok",
              retry: false,
              imageCount: 1,
              imageBytes: TOOL_PICTURE.length,
              firstTextMs: expect.any(Number),
              sentBytes: increment!.bytes,
            }),
            expect.objectContaining({
              httpStatus: failure === "http" ? 404 : 200,
              outcome: failure === "http" ? "http-error" : "failed",
              retry: false,
              imageCount: 1,
              imageBytes: CURRENT_PICTURE.length,
              sentBytes: rejected!.bytes,
            }),
            expect.objectContaining({
              httpStatus: 200,
              outcome: "ok",
              retry: true,
              imageCount: 1,
              imageBytes: CURRENT_PICTURE.length,
              firstTextMs: expect.any(Number),
              sentBytes: rebuilt!.bytes,
            }),
          ]),
        );
        const failed = page.records.find((row) => row.outcome !== "ok");
        expect(failed?.cacheHitRate).toBeUndefined();
        expect(page.records.find((row) => row.sentBytes === increment!.bytes)?.cacheHitRate).toBe(1 / 7);
        expect(page.records.find((row) => row.sentBytes === rebuilt!.bytes)?.cacheHitRate).toBe(5 / 7);
        expect(failed?.firstTextMs).toBeUndefined();
        expect(failed?.tokensPerSecond).toBeUndefined();
        for (const row of page.records) {
          expect(row).toMatchObject({
            encoding: "off",
            providerName: "Responses fixture",
            originalBytes: row.sentBytes,
          });
          if (row.firstTextMs !== undefined)
            expect(row.totalMs).toBeGreaterThanOrEqual(row.firstTextMs);
        }
        expect((await fixture.readUnrelatedSession()).summary.requests).toBe(0);
        const raw = await fixture.readRawRecords();
        for (const value of [
          fixture.sessionId,
          "fixture upload",
          "fixture-only-key",
          "resp_tool",
          "data:image",
          "prompt_cache_key",
        ]) {
          expect(raw).not.toContain(value);
        }
      });
    },
  );

  it("keeps stateless history policy, cache key and byte counts across Zstd downgrade", async () => {
    await withResponsesFixture({ baseURL: autoCompressionBase }, async (fixture) => {
      fixture.setMaxImages(1);
      fixture.prepareForModel.mockImplementation(async ({ data, mediaType }) => ({
        data: Buffer.from("small"),
        mediaType,
        compressed: true,
        strategy: "png-optimized",
        resized: false,
        originalSizeBytes: data.length,
        transformedSizeBytes: 5,
      }));
      fixture.replies.push(
        () => new Response(null, { status: 415 }),
        () => completedStream("resp_custom"),
        () => completedStream("resp_custom_again"),
      );
      const history = [
        user("fixture old", HISTORY_PICTURE),
        user("fixture current", CURRENT_PICTURE),
      ];
      await expect(fixture.invoke(history)).resolves.toMatchObject({ text: ANSWER });
      await fixture.invoke([
        ...history,
        { role: "assistant", content: ANSWER },
        user("fixture follow-up"),
      ]);

      const [compressed, plain, next] = fixture.wire;
      expect(fixture.wire.map((request) => request.encoding)).toEqual(["zstd", null, null]);
      expect(plain!.plaintext).toBe(compressed!.plaintext);
      for (const request of fixture.wire) {
        expect(request.body).toMatchObject({
          store: false,
          prompt_cache_key: compressed!.body.prompt_cache_key,
        });
        expect(request.body).not.toHaveProperty("previous_response_id");
        expect(request.plaintext).toContain("fixture old");
        expect(request.plaintext).toContain(image("c21hbGw=").dataUrl);
        expect(request.plaintext).not.toContain(image(HISTORY_PICTURE).dataUrl);
      }
      const page = await fixture.readRecords(3);
      expect(page.summary).toMatchObject({
        requests: 3,
        retries: 1,
        savedBytes: plain!.bytes - compressed!.bytes,
      });
      expect(page.records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            encoding: "zstd",
            retry: false,
            outcome: "http-error",
            httpStatus: 415,
            imageCount: 1,
            imageBytes: 8,
            originalBytes: plain!.bytes,
            sentBytes: compressed!.bytes,
          }),
          expect.objectContaining({
            encoding: "off",
            retry: true,
            outcome: "ok",
            imageCount: 1,
            imageBytes: 8,
            firstTextMs: expect.any(Number),
            originalBytes: plain!.bytes,
            sentBytes: plain!.bytes,
          }),
          expect.objectContaining({
            encoding: "off",
            retry: false,
            outcome: "ok",
            imageCount: 1,
            imageBytes: 8,
            firstTextMs: expect.any(Number),
            sentBytes: next!.bytes,
          }),
        ]),
      );
      expect(page.records.find((row) => row.httpStatus === 415)?.firstTextMs).toBeUndefined();
      expect(page.records.find((row) => row.httpStatus === 415)?.tokensPerSecond).toBeUndefined();
    });
  });

  it.each(["chat", "responses"] as const)(
    "preflights %s images with the same stateless budget and creates no row for an oversized current upload",
    async (protocol) => {
      const chat = protocol === "chat";
      await withResponsesFixture({ baseURL: "https://model.invalid/v1", chat }, async (fixture) => {
        fixture.setMaxImages(1);
        fixture.replies.push(chat ? completedChatStream : () => completedStream("resp_stateless"));
        const old = user("fixture historical image", HISTORY_PICTURE);
        await expect(
          fixture.invoke([old, user("fixture valid current", CURRENT_PICTURE)]),
        ).resolves.toMatchObject({ text: ANSWER });
        await expect(
          fixture.invoke([
            old,
            user("fixture oversized current", CURRENT_PICTURE, SECOND_HISTORY_PICTURE),
          ]),
        ).rejects.toMatchObject({ code: MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE });
        expect(fixture.wire).toHaveLength(1);
        expect(fixture.wire[0]!.plaintext).toContain("fixture historical image");
        expect(fixture.wire[0]!.plaintext).toContain(image(CURRENT_PICTURE).dataUrl);
        expect(fixture.wire[0]!.plaintext).not.toContain(image(HISTORY_PICTURE).dataUrl);
        const page = await fixture.readRecords(1);
        expect(page.records[0]).toMatchObject({
          imageCount: 1,
          imageBytes: CURRENT_PICTURE.length,
          retry: false,
        });
      });
    },
  );

  it.each([
    [
      "text",
      [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "msg_text" },
        },
        { type: "response.output_text.delta", item_id: "msg_text", delta: ANSWER },
      ],
    ],
    [
      "reasoning",
      [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "reasoning", id: "rs_fixture" },
        },
        { type: "response.reasoning_summary_part.added", item_id: "rs_fixture", summary_index: 0 },
        {
          type: "response.reasoning_summary_text.delta",
          item_id: "rs_fixture",
          summary_index: 0,
          delta: "fixture reasoning",
        },
      ],
    ],
    ["tool arguments", [toolAdded, toolDelta]],
  ] as const)(
    "records %s received in the same transport chunk as an SSE error and never replays",
    async (_kind, output) => {
      await withResponsesFixture({ baseURL: officialBase, responsesStateful: true, streaming: true }, async (fixture) => {
        fixture.replies.push(
          () => completedStream("resp_seed"),
          () => sse(created("resp_partial"), ...output, expired),
        );
        const seed = user("fixture first");
        await fixture.invoke([seed]);
        await expect(
          fixture.invoke([seed, { role: "assistant", content: ANSWER }, user("fixture next")]),
        ).rejects.toBeDefined();
        expect(fixture.wire).toHaveLength(2);
        expect(fixture.wire[1]?.body.previous_response_id).toBe("resp_seed");
        const page = await fixture.readRecords(2);
        expect(page.summary.retries).toBe(0);
        expect(page.records.find((row) => row.outcome === "failed")).toMatchObject({
          firstTextMs: expect.any(Number),
          httpStatus: 200,
          retry: false,
        });
      });
    },
  );
});

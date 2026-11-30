import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, brotliDecompressSync, zstdDecompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { runWithModelInvocationContext } from "@zcode/contracts";
import { TestAiSdkModelAdapter, TestProviderConfigFixture } from "./test-provider-config.js";
import type {
  ModelRequestActiveRecord,
  ModelRequestRecord,
} from "@zcode/shared/model-request-records";
import {
  appendModelRequestRecords,
  projectLegacyModelRequestProviderNames,
  readModelRequestRecords,
  safeModelRequestRecordLabel,
} from "@zcode/shared/model-request-records/node";
import {
  createNetworkProxyFetch,
  withNetworkRequestSendObservation,
} from "../src/network/proxy-fetch.js";
import { createRequestCompressionFetch, resolveRequestCompression } from "../src/model/request-compression/index.js";
import { measureRequestImages } from "../src/model/request-recording/images.js";
import {
  createModelRequestRecordTarget,
  ModelRequestRecording,
  readActiveModelRequestRecords,
} from "../src/model/request-recording/index.js";

const fixtureUrl = "https://provider.invalid/model";
const uncompressed = JSON.stringify({
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "正文".repeat(500) },
        { type: "image_url", image_url: { url: "data:image/png;base64,YWJjZA==" } },
        { type: "image_url", image_url: { url: "https://provider.invalid/ignored-image" } },
      ],
    },
  ],
});
const request = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: uncompressed,
};

function recordingHarness() {
  let time = 0;
  let dispatched = false;
  const active: ModelRequestActiveRecord[] = [];
  const rows: ModelRequestRecord[] = [];
  const target = {
    begin: (row: ModelRequestActiveRecord) => active.push(row),
    nextIsRetry: () => {
      const retry = dispatched;
      dispatched = true;
      return retry;
    },
    write: async (records: readonly ModelRequestRecord[]) => {
      rows.push(...records);
    },
  };
  return {
    active,
    rows,
    setTime: (value: number) => {
      time = value;
    },
    recorder: new ModelRequestRecording(
      target,
      { provider: "demo-provider", model: "demo-model" },
      () => time,
    ),
  };
}

async function withFixture(run: (directory: string) => Promise<void>): Promise<void> {
  const cache = fileURLToPath(new URL("../../../../../.cache/", import.meta.url));
  await mkdir(cache, { recursive: true });
  expect((await lstat(cache)).isSymbolicLink()).toBe(false);
  const directory = await mkdtemp(join(cache, "request-records-test-"));
  try {
    await run(directory);
  } finally {
    // 只清理本用例创建的非链接目录。
    if (dirname(await realpath(directory)) === (await realpath(cache))) {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

describe("model request recording", () => {
  it("limits automatic request compression to the exact configured HTTPS Base URLs", () => {
    expect(resolveRequestCompression(undefined, "https://www.didudidu.asia/v1")).toBe("zstd");
    expect(resolveRequestCompression("auto", "https://154.219.111.56/v1/")).toBe("zstd");
    for (const base of [
      "https://www.didudidu.asia.invalid/v1", "http://www.didudidu.asia/v1",
      "https://www.didudidu.asia:9443/v1", "https://www.didudidu.asia/v1/other",
      "https://www.didudidu.asia/v1#", "https://www.didudidu.asia/v1?", "https://www.didudidu.asia/a/../v1",
    ]) expect(resolveRequestCompression("auto", base)).toBe("off");
    expect(resolveRequestCompression("off", "https://www.didudidu.asia/v1")).toBe("off");
    expect(resolveRequestCompression("zstd", fixtureUrl)).toBe("zstd");
  });

  it("logs Zstd's actual bytes and downgrades to the original JSON only on 415", async () => {
    const { rows, recorder } = recordingHarness();
    const seen: Array<{ encoding: string | null; text: string }> = [];
    const transport: typeof fetch = async (_url, init) => {
      const encoding = new Headers(init?.headers).get("content-encoding");
      const text = encoding === "zstd"
        ? zstdDecompressSync(Buffer.from(init?.body as ArrayBuffer)).toString()
        : String(init?.body);
      seen.push({ encoding, text });
      return new Response(null, { status: encoding === "zstd" ? 415 : 200 });
    };
    const state = { brotliUnsupported: false, zstdUnsupported: false };
    const send = createRequestCompressionFetch({
      algorithm: "zstd", providerId: "fixture", fetch: transport, state,
      observeAttempt: (attempt) => recorder.wrap(transport, attempt),
    });
    expect((await send(fixtureUrl, request)).status).toBe(200);
    expect((await send(fixtureUrl, request)).status).toBe(200);
    await recorder.finish({ ok: true });
    expect(seen).toEqual(["zstd", null, null].map((encoding) => ({ encoding, text: uncompressed })));
    expect(rows.map(({ encoding, retry }) => [encoding, retry])).toEqual([
      ["zstd", false], ["off", true], ["off", true],
    ]);
    expect(rows[0]?.sentBytes).toBeLessThan(Buffer.byteLength(uncompressed));
    expect(rows[1]?.sentBytes).toBe(Buffer.byteLength(uncompressed));
    const invalid = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 400 }));
    expect((await createRequestCompressionFetch({ algorithm: "zstd", providerId: "fixture", fetch: invalid })(fixtureUrl, request)).status).toBe(400);
    expect(invalid).toHaveBeenCalledTimes(1);
  });

  it("does not retry rejected Zstd after cancellation or remember a failed fallback", async () => {
    const aborted = new AbortController();
    const abortedTransport = vi.fn<typeof fetch>(async () => {
      aborted.abort(new Error("fixture-cancel"));
      return new Response(null, { status: 415 });
    });
    const state = { brotliUnsupported: false, zstdUnsupported: false };
    await expect(createRequestCompressionFetch({ algorithm: "zstd", providerId: "fixture", fetch: abortedTransport, state })(fixtureUrl, {
      ...request, signal: aborted.signal,
    })).rejects.toThrow("fixture-cancel");
    expect(abortedTransport).toHaveBeenCalledTimes(1);
    expect(state.zstdUnsupported).toBe(false);
    const fail = vi.fn<typeof fetch>(async (_url, init) => new Response(null, {
      status: new Headers(init?.headers).has("content-encoding") ? 415 : 400,
    }));
    const send = createRequestCompressionFetch({ algorithm: "zstd", providerId: "fixture", fetch: fail, state });
    await send(fixtureUrl, request);
    await send(fixtureUrl, request);
    expect(fail).toHaveBeenCalledTimes(4);
    expect(state.zstdUnsupported).toBe(false);
  });

  it("applies protocol-native caching by default even for custom endpoints", async () => {
    const bodies: Record<string, unknown>[] = [];
    const adapter = new TestAiSdkModelAdapter({
      registry: new TestProviderConfigFixture({ providers: {
        chat: { kind: "openai-compatible", apiKey: "fixture", baseURL: fixtureUrl },
        messages: { kind: "anthropic", apiKey: "fixture", baseURL: fixtureUrl },
      } }),
      env: { ZCODE_RUNTIME_ENV: "test" },
      transport: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ error: { message: "fixture" } }, { status: 400 });
      },
      retry: { maxAttempts: 1 },
    });
    async function call(providerId: string, sessionId: string) {
      const model = adapter.createModel({ providerId, modelId: "model-a" });
      await expect(runWithModelInvocationContext({ metadata: { sessionId } }, () =>
        model.generateText({ messages: [{ role: "user", content: "meaningful prefix" }] }),
      )).rejects.toBeDefined();
    }
    await call("chat", "same-fixture-session");
    await call("chat", "same-fixture-session");
    await call("chat", "other-fixture-session");
    await call("messages", "same-fixture-session");
    expect(bodies[0]?.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/u);
    expect(bodies[0]?.prompt_cache_key).toBe(bodies[1]?.prompt_cache_key);
    expect(bodies[0]?.prompt_cache_key).not.toBe(bodies[2]?.prompt_cache_key);
    expect(bodies[3]).not.toHaveProperty("prompt_cache_key");
    expect(bodies[3]?.messages).toEqual([expect.objectContaining({
      role: "user", content: [expect.objectContaining({ cache_control: { type: "ephemeral" } })],
    })]);
  });

  it.each([
    { label: "hit", cachedTokens: 2, expected: 2 / 3 },
    { label: "explicit miss", cachedTokens: 0, expected: 0 },
    { label: "unreported cache usage", cachedTokens: undefined, expected: undefined },
  ])("records non-streaming Chat with $label without estimating speed", async ({ cachedTokens, expected }) => {
    await withFixture(async (dir) => {
      const adapter = new TestAiSdkModelAdapter({
        registry: new TestProviderConfigFixture({ providers: {
          fixture: { kind: "openai-compatible", apiKey: "fixture", baseURL: fixtureUrl },
        } }),
        debugDir: join(dir, "rollout"), env: { ZCODE_RUNTIME_ENV: "test" },
        transport: async () => Response.json({
          id: "fixture", object: "chat.completion", created: 1, model: "model-a",
          choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 3,
            completion_tokens: 1,
            total_tokens: 4,
            ...(cachedTokens === undefined ? {} : {
              prompt_tokens_details: { cached_tokens: cachedTokens },
            }),
          },
        }),
      });
      const model = adapter.createModel({ providerId: "fixture", modelId: "model-a" });
      const result = await runWithModelInvocationContext(
        { metadata: { sessionId: "fixture-one-shot" } },
        () => model.generateText({ messages: [{ role: "user", content: "test" }] }),
      );
      expect(result.usage).toMatchObject({ inputTokens: 3, cacheReadTokens: cachedTokens ?? 0 });
      await vi.waitFor(async () => {
        const page = await readModelRequestRecords(dir, "fixture-one-shot");
        expect(page.records[0]?.firstTextMs).toBeGreaterThanOrEqual(0);
        expect(page.records[0]?.tokensPerSecond).toBeUndefined();
        expect(page.records[0]?.cacheHitRate).toBe(expected);
      });
    });
  });

  it.each([
    { label: "hit and write", cachedTokens: 6, writeTokens: 3, expected: 6 / 11 },
    { label: "explicit miss", cachedTokens: 0, writeTokens: 3, expected: 0 },
    { label: "unreported cache read", cachedTokens: undefined, writeTokens: 3, expected: undefined },
  ])("records Anthropic streaming $label without double-counting cached input", async ({ cachedTokens, writeTokens, expected }) => {
    await withFixture(async (dir) => {
      const frames = [
        {
          type: "message_start",
          message: {
            id: "msg_fixture", type: "message", role: "assistant", model: "model-a", content: [],
            stop_reason: null, stop_sequence: null,
            usage: {
              input_tokens: 2,
              output_tokens: 0,
              cache_creation_input_tokens: writeTokens,
              ...(cachedTokens === undefined ? {} : { cache_read_input_tokens: cachedTokens }),
            },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ];
      const payload = frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
      const adapter = new TestAiSdkModelAdapter({
        registry: new TestProviderConfigFixture({
          providers: { fixture: { kind: "anthropic", apiKey: "fixture-key", baseURL: fixtureUrl } },
        }),
        debugDir: join(dir, "rollout"),
        env: { ZCODE_RUNTIME_ENV: "test" },
        retry: { maxAttempts: 1 },
        transport: async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }),
      });
      const model = adapter.createModel({ providerId: "fixture", modelId: "model-a" });
      const sessionId = "fixture-anthropic-cache";
      await runWithModelInvocationContext({ metadata: { sessionId } }, async () => {
        let usage: unknown;
        for await (const event of model.streamText({ messages: [{ role: "user", content: "test" }] })) {
          if (event.type === "finish") usage = event.usage;
        }
        expect(usage).toMatchObject({
          inputTokens: 2 + (cachedTokens ?? 0) + writeTokens,
          cacheReadTokens: cachedTokens ?? 0,
          cacheWriteTokens: writeTokens,
        });
      });
      await vi.waitFor(async () => {
        const page = await readModelRequestRecords(dir, sessionId);
        expect(page.records).toHaveLength(1);
        expect(page.records[0]?.cacheHitRate).toBe(expected);
      });
    });
  });

  it("includes native Responses tool image blocks while ignoring image strings in text", () => {
    const inline = { type: "input_image", image_url: "data:image/png;base64,YWJjZA==" };
    expect(measureRequestImages(JSON.stringify({
      input: [
        { role: "user", content: [inline, { type: "input_text", text: "input_image" }] },
        { type: "function_call_output", output: [inline, { type: "input_image", image_url: fixtureUrl }] },
        { type: "function_call_output", output: "input_image" },
      ],
    }))).toEqual({ imageCount: 3, imageBytes: 16 });
  });
  it("rejects whitespace-prefixed paths before writing provider or model labels", () => {
    expect(safeModelRequestRecordLabel("  C:/synthetic/provider")).toBe("—");
    expect(safeModelRequestRecordLabel("  /synthetic/model")).toBe("—");
    expect(safeModelRequestRecordLabel("  org/model-name  ")).toBe("org/model-name");
  });
  it.each(["direct", "proxy"] as const)(
    "times the %s client send independently of when the receiver reads and responds",
    async (path) => {
      const payloadReceived = Promise.withResolvers<string>();
      const read = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const onReadComplete = vi.fn();
      const server = http.createServer((incoming, response) => {
        void read.promise.then(() => {
          let body = "";
          incoming.setEncoding("utf8");
          incoming.on("data", (chunk: string) => {
            body += chunk;
          });
          incoming.once("end", () => {
            onReadComplete();
            payloadReceived.resolve(body);
            void release.promise.then(() => response.end("synthetic response"));
          });
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { rows, recorder, setTime } = recordingHarness();
      const transport = createNetworkProxyFetch({
        observeRequestBodySend: true,
        env: {},
        ...(path === "proxy" ? { httpProxy: origin } : {}),
      });
      const onSent = vi.fn();
      const send = recorder.wrap(transport, { encoding: "off" }, (mark, dispatch) =>
        withNetworkRequestSendObservation(() => {
          setTime(12);
          mark();
          onSent();
        }, dispatch),
      );
      const abort = AbortSignal.timeout(3000);
      const response = send(path === "proxy" ? "http://provider.invalid/model" : origin, {
        ...request,
        signal: abort,
      });
      void response.catch(() => undefined);
      try {
        await vi.waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
        // 本机完成信号不等对端应用读完；也不能把它描述成上游确认。
        expect(onReadComplete).not.toHaveBeenCalled();
        read.resolve();
        await expect(Promise.race([payloadReceived.promise, response])).resolves.toBe(uncompressed);
        setTime(1000);
        release.resolve();
        expect(await (await response).text()).toBe("synthetic response");
        await recorder.finish({ ok: true });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ sendMs: 12, totalMs: 1000 });
      } finally {
        read.resolve();
        release.resolve();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("does not give a cancelled upload the send duration of a concurrent native request to the same URL", async () => {
    const received = Promise.withResolvers<void>();
    const server = http.createServer((incoming, outgoing) => {
      if (incoming.headers["x-fixture"] === "partial") {
        incoming.once("data", () => received.resolve());
      } else {
        incoming.resume();
        incoming.once("end", () => outgoing.end("other response"));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { rows, recorder } = recordingHarness();
    const other = recordingHarness();
    const controller = new AbortController();
    const transport = createNetworkProxyFetch({ observeRequestBodySend: true, env: {} });
    const send = recorder.wrap(
      transport,
      { encoding: "unknown" },
      withNetworkRequestSendObservation,
    );
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = send(address, {
      method: "POST",
      headers: { "x-fixture": "partial" },
      body: new ReadableStream({ start: (stream) => stream.enqueue(new Uint8Array([1])) }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      ...{ duplex: "half" },
    });
    void response.catch(() => undefined);
    try {
      await Promise.race([received.promise, response]);
      const sendOther = other.recorder.wrap(
        transport,
        { encoding: "off" },
        withNetworkRequestSendObservation,
      );
      const otherResponse = await sendOther(address, {
        ...request,
        signal: AbortSignal.timeout(3000),
      });
      expect(await otherResponse.text()).toBe("other response");
      await other.recorder.finish({ ok: true });
      expect(other.rows[0]?.sendMs).toBeDefined();
      controller.abort();
      await expect(response).rejects.toMatchObject({ name: "AbortError" });
      await recorder.finish({ ok: false, cancelled: true });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: "cancelled" });
      expect(rows[0]?.sendMs).toBeUndefined();
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("records Brotli rejection and successful Gzip fallback as distinct physical requests", async () => {
    const { active, rows, recorder, setTime } = recordingHarness();
    const calls: { encoding: string | null; bytes: number }[] = [];
    const transport: typeof fetch = async (_input, init) => {
      const encoding = new Headers(init?.headers).get("content-encoding");
      const body = Buffer.from(init?.body as ArrayBuffer);
      calls.push({ encoding, bytes: body.length });
      expect((encoding === "br" ? brotliDecompressSync(body) : gunzipSync(body)).toString()).toBe(
        uncompressed,
      );
      setTime(calls.length === 1 ? 15 : 30);
      return encoding === "br" ? new Response("not used", { status: 415 }) : new Response("答复");
    };
    const send = createRequestCompressionFetch({
      algorithm: "brotli",
      providerId: "demo-provider",
      fetch: transport,
      observeAttempt: (meta) =>
        recorder.wrap(transport, meta, (mark, dispatch) => {
          const result = dispatch();
          setTime(calls.length === 1 ? 6 : 23);
          mark();
          setTime(calls.length === 1 ? 15 : 30);
          return result;
        }),
    });
    const response = await send(fixtureUrl, request);
    expect(active).toEqual([
      expect.objectContaining({ encoding: "brotli", retry: false, outcome: "pending" }),
      expect.objectContaining({ encoding: "gzip", retry: true, outcome: "pending" }),
    ]);
    expect(active[0]?.id).not.toBe(active[1]?.id);
    setTime(115);
    recorder.markOutput();
    setTime(165);
    recorder.markOutput();
    setTime(315);
    recorder.markOutputEnd();
    expect(await response.text()).toBe("答复");
    await recorder.finish({
      ok: true,
      usage: { outputTokens: 20, inputTokens: 3_000, cacheReadTokens: 2_000 },
    });
    await recorder.finish({ ok: true });
    expect(calls.map((call) => call.encoding)).toEqual(["br", "gzip"]);
    expect(rows.map(({ id }) => id)).toEqual(active.map(({ id }) => id));
    expect(rows[0]).toMatchObject({
      encoding: "brotli",
      httpStatus: 415,
      retry: false,
      outcome: "http-error",
      totalMs: 15,
      sendMs: 6,
      originalBytes: Buffer.byteLength(uncompressed),
      sentBytes: calls[0]!.bytes,
    });
    expect(rows[0]?.responseBytes).toBeUndefined();
    expect(rows[0]?.cacheHitRate).toBeUndefined();
    expect(rows[1]).toMatchObject({
      encoding: "gzip",
      httpStatus: 200,
      retry: true,
      outcome: "ok",
      imageCount: 2,
      imageBytes: 8,
      firstTextMs: 100,
      totalMs: 300,
      sendMs: 8,
      tokensPerSecond: 100,
      cacheHitRate: 2 / 3,
      sentBytes: calls[1]!.bytes,
      responseBytes: Buffer.byteLength("答复"),
    });
    expect(JSON.stringify(rows)).not.toMatch(/正文|provider\.invalid|YWJjZA|答复/u);
  });

  it("retires the first 415 while the compression fallback is still in-flight", async () => {
    await withFixture(async (dir) => {
      const sessionId = "session-slow-compression-fallback";
      const target = createModelRequestRecordTarget(join(dir, "rollout"), sessionId)!;
      const recorder = new ModelRequestRecording(target, { model: "fixture", provider: "fixture" });
      const initial = Promise.withResolvers<void>();
      const fallback = Promise.withResolvers<void>();
      const encodings: string[] = [];
      const transport: typeof fetch = async (_input, init) => {
        const encoding = new Headers(init?.headers).get("content-encoding");
        if (encoding === "br") {
          encodings.push(encoding);
          await initial.promise;
          return new Response(null, { status: 415 });
        }
        if (encoding === "gzip") {
          encodings.push(encoding);
          await fallback.promise;
          return new Response("fixture answer");
        }
        throw new Error("Unexpected fixture encoding");
      };
      const send = createRequestCompressionFetch({
        algorithm: "brotli",
        providerId: "fixture",
        fetch: transport,
        observeAttempt: (metadata) => recorder.wrap(transport, metadata),
      });
      const response = send(fixtureUrl, request);
      void response.catch(() => undefined);
      try {
        await vi.waitFor(() => expect(encodings).toEqual(["br"]));
        const [first] = readActiveModelRequestRecords(sessionId);
        expect(first).toMatchObject({ encoding: "brotli", outcome: "pending", retry: false });
        expect((await readModelRequestRecords(dir, sessionId)).records).toEqual([]);

        initial.resolve();
        await vi.waitFor(() => expect(encodings).toEqual(["br", "gzip"]));
        const activeRetry = readActiveModelRequestRecords(sessionId).find(({ retry }) => retry);
        expect(activeRetry).toMatchObject({ encoding: "gzip", outcome: "pending", retry: true });
        expect(activeRetry!.id).not.toBe(first!.id);
        // 等待后台记录写盘即可，不能等降级出站拿到响应，更不能附上后续成功的 usage。
        const rejected = await vi.waitFor(async () => {
          const { records } = await readModelRequestRecords(dir, sessionId);
          expect(records).toEqual([
            expect.objectContaining({
              id: first!.id,
              startedAt: first!.startedAt,
              outcome: "http-error",
              httpStatus: 415,
            }),
          ]);
          expect(records[0]?.cacheHitRate).toBeUndefined();
          expect(readActiveModelRequestRecords(sessionId)).toEqual([activeRetry]);
          return records[0]!;
        });

        fallback.resolve();
        expect(await (await response).text()).toBe("fixture answer");
        await recorder.finish({ ok: true, usage: { inputTokens: 20, cacheReadTokens: 5 } });
        expect(readActiveModelRequestRecords(sessionId)).toEqual([]);
        const { records, summary } = await readModelRequestRecords(dir, sessionId);
        expect(records).toHaveLength(2);
        expect(records.find(({ id }) => id === first!.id)).toEqual(rejected);
        expect(records.find(({ id }) => id === activeRetry!.id)).toMatchObject({
          startedAt: activeRetry!.startedAt,
          outcome: "ok",
          retry: true,
          cacheHitRate: 0.25,
        });
        expect(summary).toMatchObject({ requests: 2, retries: 1 });
      } finally {
        initial.resolve();
        fallback.resolve();
        await response.catch(() => undefined);
        await recorder.finish({ ok: false });
      }
    });
  });

  it("keeps the HTTP status when transport throws a structured 415 before Gzip fallback", async () => {
    const { rows, recorder } = recordingHarness();
    const transport: typeof fetch = async (_input, init) => {
      if (new Headers(init?.headers).get("content-encoding") === "br") {
        throw Object.assign(new Error("synthetic upstream detail"), { statusCode: 415 });
      }
      return new Response("ok");
    };
    const send = createRequestCompressionFetch({
      algorithm: "brotli",
      providerId: "demo-provider",
      fetch: transport,
      observeAttempt: (meta) => recorder.wrap(transport, meta),
    });
    expect(await (await send(fixtureUrl, request)).text()).toBe("ok");
    await recorder.finish({ ok: true });
    expect(rows).toMatchObject([
      { encoding: "brotli", httpStatus: 415, outcome: "http-error", retry: false },
      { encoding: "gzip", httpStatus: 200, outcome: "ok", retry: true },
    ]);
    expect(JSON.stringify(rows)).not.toContain("synthetic upstream detail");
  });

  it("preserves uncompressed UTF-8 bytes, marks no-text output as missing and counts consumed bytes", async () => {
    const { rows, recorder } = recordingHarness();
    const transport = vi.fn<typeof fetch>(async () => new Response("ok"));
    const send = createRequestCompressionFetch({
      algorithm: "off",
      providerId: "demo-provider",
      fetch: transport,
      observeAttempt: (meta) => recorder.wrap(transport, meta),
    });
    expect(await (await send(fixtureUrl, request)).text()).toBe("ok");
    expect(transport).toHaveBeenCalledWith(fixtureUrl, request);
    await recorder.finish({ ok: true });
    const bytes = Buffer.byteLength(uncompressed);
    expect(rows[0]).toMatchObject({
      encoding: "off",
      originalBytes: bytes,
      sentBytes: bytes,
      responseBytes: 2,
    });
    expect(rows[0]?.firstTextMs).toBeUndefined();
    expect(rows[0]?.tokensPerSecond).toBeUndefined();
    expect(rows[0]?.cacheHitRate).toBeUndefined();
  });

  it.each([
    { inputTokens: 10 },
    { inputTokens: 0, cacheReadTokens: 0 },
    { inputTokens: 10, cacheReadTokens: 11 },
    { inputTokens: 10, cacheReadTokens: -1 },
    { inputTokens: 10, cacheReadTokens: NaN },
  ])("leaves the cache rate missing for invalid usage %j", async (usage) => {
    const { rows, recorder } = recordingHarness();
    const response = await recorder.wrap(async () => new Response("ok"), { encoding: "off" })(
      fixtureUrl,
      request,
    );
    await response.text();
    await recorder.finish({ ok: true, usage });
    expect(rows[0]?.cacheHitRate).toBeUndefined();
  });

  it("skips pre-aborted and routing-failed calls, and settles a dispatched read as cancelled", async () => {
    await withFixture(async (dir) => {
      const sessionId = "session-cancelled-read";
      const target = createModelRequestRecordTarget(join(dir, "rollout"), sessionId)!;
      const recorder = new ModelRequestRecording(target, { model: "fixture", provider: "fixture" });
      const transport = vi.fn<typeof fetch>(async (_input, init) => {
        init?.signal?.throwIfAborted();
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
            },
          }),
        );
      });
      const aborted = AbortSignal.abort(new Error("synthetic cancellation"));
      const metadata = { encoding: "off" as const };
      await expect(
        recorder.wrap(transport, metadata)(fixtureUrl, { signal: aborted }),
      ).rejects.toThrow("synthetic cancellation");
      const failBeforeRoute = createRequestCompressionFetch({
        algorithm: "off",
        providerId: "demo-provider",
        fetch: transport,
        observeAttempt: () => async () => {
          throw new Error("synthetic route failure");
        },
      });
      await expect(failBeforeRoute(fixtureUrl, request)).rejects.toThrow("synthetic route failure");
      expect(readActiveModelRequestRecords(sessionId)).toEqual([]);
      expect((await readModelRequestRecords(dir, sessionId)).records).toEqual([]);

      const response = await recorder.wrap(transport, metadata)(fixtureUrl);
      const [pending] = readActiveModelRequestRecords(sessionId);
      expect(pending).toMatchObject({ outcome: "pending", retry: false });
      const reader = response.body!.getReader();
      expect((await reader.read()).value?.byteLength).toBe(2);
      await reader.cancel();
      await recorder.finish({ ok: false, cancelled: true });
      const { records } = await readModelRequestRecords(dir, sessionId);
      expect(records).toEqual([
        expect.objectContaining({
          id: pending?.id,
          outcome: "cancelled",
          retry: false,
          responseBytes: 2,
        }),
      ]);
      expect(records[0]?.originalBytes).toBeUndefined();
      expect(readActiveModelRequestRecords(sessionId)).toEqual([]);
    });
  });

  it("keeps overlapping requests in the same session isolated when one settles first", async () => {
    await withFixture(async (dir) => {
      const sessionId = "session-overlapping-requests";
      const rollout = join(dir, "rollout");
      const first = new ModelRequestRecording(createModelRequestRecordTarget(rollout, sessionId)!, {
        model: "fixture-one",
        provider: "fixture",
      });
      const second = new ModelRequestRecording(createModelRequestRecordTarget(rollout, sessionId)!, {
        model: "fixture-two",
        provider: "fixture",
      });
      const encoding = { encoding: "off" } as const;
      const ok = await first.wrap(async () => new Response("fixture"), encoding)(fixtureUrl);
      const reply = Promise.withResolvers<void>();
      const failed = second.wrap(async () => {
        await reply.promise;
        return new Response(null, { status: 503 });
      }, encoding)(fixtureUrl);
      void failed.catch(() => undefined);
      try {
        const active = readActiveModelRequestRecords(sessionId);
        expect(active).toHaveLength(2);
        const a = active.find(({ model }) => model === "fixture-one");
        const b = active.find(({ model }) => model === "fixture-two");
        expect(a).toMatchObject({ outcome: "pending", retry: false });
        expect(b).toMatchObject({ outcome: "pending", retry: false });
        expect(a!.id).not.toBe(b!.id);

        expect(await ok.text()).toBe("fixture");
        await first.finish({ ok: true });
        expect(readActiveModelRequestRecords(sessionId)).toEqual([b]);
        expect((await readModelRequestRecords(dir, sessionId)).records).toEqual([
          expect.objectContaining({ id: a!.id, outcome: "ok" }),
        ]);
        reply.resolve();
        expect((await failed).status).toBe(503);
        await second.finish({ ok: false });
        expect(readActiveModelRequestRecords(sessionId)).toEqual([]);
        const { records } = await readModelRequestRecords(dir, sessionId);
        expect(records).toHaveLength(2);
        expect(records).toContainEqual(
          expect.objectContaining({ id: b!.id, outcome: "http-error", httpStatus: 503 }),
        );
      } finally {
        reply.resolve();
        await failed.catch(() => undefined);
        await Promise.all([first.finish({ ok: false }), second.finish({ ok: false })]);
      }
    });
  });

  it("withdraws its in-flight row when terminal recording cannot write to disk", async () => {
    await withFixture(async (dir) => {
      const blockedDirectory = join(dir, "not-a-directory");
      await writeFile(blockedDirectory, "fixture sentinel", { flag: "wx" });
      const sessionId = "session-record-write-failure";
      const target = createModelRequestRecordTarget(blockedDirectory, sessionId)!;
      const recorder = new ModelRequestRecording(target, { model: "fixture", provider: "fixture" });
      const response = await recorder.wrap(async () => new Response("fixture"), {
        encoding: "off",
      })(fixtureUrl);
      expect(readActiveModelRequestRecords(sessionId)).toEqual([
        expect.objectContaining({ outcome: "pending" }),
      ]);
      expect(await response.text()).toBe("fixture");
      await expect(recorder.finish({ ok: true })).resolves.toBeUndefined();
      expect(readActiveModelRequestRecords(sessionId)).toEqual([]);
      expect(await readFile(blockedDirectory, "utf8")).toBe("fixture sentinel");
    });
  });

  it("binds concurrent SDK streams of one model to the correct session and observes its text and usage", async () => {
    await withFixture(async (dir) => {
      const metadata = {
        id: "fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: "model-a",
      };
      const payload =
        [
          {
            ...metadata,
            choices: [
              { index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null },
            ],
          },
          { ...metadata, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          {
            ...metadata,
            choices: [],
            usage: {
              prompt_tokens: 5,
              completion_tokens: 2,
              total_tokens: 7,
              prompt_tokens_details: { cached_tokens: 3 },
            },
          },
        ]
          .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
          .join("") + "data: [DONE]\n\n";
      const calls: number[] = [];
      const reply = Promise.withResolvers<void>();
      const transport: typeof fetch = async (_input, init) => {
        calls.push(Buffer.byteLength(init?.body as string));
        await reply.promise;
        return new Response(payload, { headers: { "content-type": "text/event-stream" } });
      };
      const registry = new TestProviderConfigFixture({
        providers: {
          fixture: { kind: "openai-compatible", apiKey: "fixture-key", baseURL: fixtureUrl },
        },
      });
      const adapter = new TestAiSdkModelAdapter({
        registry,
        debugDir: join(dir, "rollout"),
        env: { ZCODE_RUNTIME_ENV: "test" },
        transport,
        retry: { maxAttempts: 1 },
      });
      const model = adapter.createModel({
        providerId: "fixture",
        modelId: "model-a",
        providerName: "自定义测试渠道",
      });
      const stream = (
        sessionId: string,
        operation: "session_title_generation" | "project_memory_extract",
      ) =>
        runWithModelInvocationContext(
          { metadata: { sessionId }, modelCall: { operation } },
          async () => {
            const events: string[] = [];
            for await (const event of model.streamText({
              messages: [{ role: "user", content: `test ${sessionId}` }],
            })) {
              events.push(event.type);
            }
            expect(events).toContain("finish");
          },
        );
      const completion = Promise.all([
        stream("session-one", "session_title_generation"),
        stream("session-two", "project_memory_extract"),
      ]);
      void completion.catch(() => undefined);
      const pending = await (async () => {
        try {
          await vi.waitFor(() => expect(calls).toHaveLength(2));
          const a = readActiveModelRequestRecords("session-one");
          const b = readActiveModelRequestRecords("session-two");
          expect(a).toEqual([
            expect.objectContaining({ outcome: "pending", purpose: "title-generation" }),
          ]);
          expect(b).toEqual([
            expect.objectContaining({ outcome: "pending", purpose: "memory-summary" }),
          ]);
          expect(a[0]?.id).not.toBe(b[0]?.id);
          expect(JSON.stringify([a, b])).not.toMatch(/provider\.invalid|fixture-key|test session/u);
          expect((await readModelRequestRecords(dir, "session-one")).records).toEqual([]);
          // Fork 使用全新会话 ID；父会话在途和终态都不能经隐式回退出现在新 ID。
          expect(readActiveModelRequestRecords("session-one-fork")).toEqual([]);
          expect((await readModelRequestRecords(dir, "session-one-fork")).records).toEqual([]);
          return [a[0]!, b[0]!] as const;
        } finally {
          reply.resolve();
          await completion;
        }
      })();
      // 模型完成不会等待旁路文件 I/O，读回验证以终态写入为准。
      const a = await vi.waitFor(async () => {
        const page = await readModelRequestRecords(dir, "session-one");
        expect(page.summary.requests).toBe(1);
        return page.records[0]!;
      });
      const b = await vi.waitFor(async () => {
        const page = await readModelRequestRecords(dir, "session-two");
        expect(page.summary.requests).toBe(1);
        return page.records[0]!;
      });
      expect(a).toMatchObject({ id: pending[0].id, startedAt: pending[0].startedAt });
      expect(b).toMatchObject({ id: pending[1].id, startedAt: pending[1].startedAt });
      expect(readActiveModelRequestRecords("session-one")).toEqual([]);
      expect(readActiveModelRequestRecords("session-two")).toEqual([]);
      expect((await readModelRequestRecords(dir, "session-one-fork")).records).toEqual([]);
      expect(a.purpose).toBe("title-generation");
      expect(b.purpose).toBe("memory-summary");
      for (const row of [a, b]) {
        expect(row).toMatchObject({
          outcome: "ok",
          model: "model-a",
          provider: "fixture",
          providerName: "自定义测试渠道",
          retry: false,
          sentBytes: calls[0],
          responseBytes: Buffer.byteLength(payload),
        });
        expect(row.sendMs).toBeUndefined(); // 注入的 fetch 不提供可验证的发送完成事件。
        expect(row.firstTextMs).toBeGreaterThanOrEqual(0);
        expect(row.tokensPerSecond).toBeGreaterThan(0);
        expect(row.cacheHitRate).toBe(0.6);
      }
    });
  });

  it("marks an empty HTTP 200 stream as failed when the runner discards it and retries", async () => {
    await withFixture(async (dir) => {
      const metadata = {
        id: "fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: "model-a",
      };
      let sends = 0;
      const transport: typeof fetch = async () => {
        const success = ++sends === 2;
        const frames = [
          ...(success
            ? [
                {
                  ...metadata,
                  choices: [
                    {
                      index: 0,
                      delta: { role: "assistant", content: "hello" },
                      finish_reason: null,
                    },
                  ],
                },
              ]
            : []),
          {
            ...metadata,
            choices: [{ index: 0, delta: {}, finish_reason: success ? "stop" : "length" }],
          },
          {
            ...metadata,
            choices: [],
            usage: {
              prompt_tokens: success ? 5 : 0,
              completion_tokens: success ? 1 : 0,
              total_tokens: success ? 6 : 0,
            },
          },
        ];
        const payload =
          frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
        return new Response(payload, { headers: { "content-type": "text/event-stream" } });
      };
      const adapter = new TestAiSdkModelAdapter({
        registry: new TestProviderConfigFixture({
          providers: {
            fixture: { kind: "openai-compatible", apiKey: "fixture-key", baseURL: fixtureUrl },
          },
        }),
        debugDir: join(dir, "rollout"),
        env: { ZCODE_RUNTIME_ENV: "test" },
        transport,
        retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
      });
      const model = adapter.createModel({ providerId: "fixture", modelId: "model-a" });
      const sessionId = "empty-retry-session";
      await runWithModelInvocationContext({ metadata: { sessionId } }, async () => {
        for await (const _event of model.streamText({
          messages: [{ role: "user", content: "fixture" }],
        })) {
          // 消费到自然结束，走真实 SDK 的空流重试路径。
        }
      });
      expect(sends).toBe(2);
      const records = await vi.waitFor(async () => {
        const page = await readModelRequestRecords(dir, sessionId);
        expect(page.summary).toMatchObject({ requests: 2, retries: 1 });
        return page.records;
      });
      expect(records.find((record) => !record.retry)).toMatchObject({
        httpStatus: 200,
        outcome: "failed",
      });
      expect(records.find((record) => record.retry)).toMatchObject({
        httpStatus: 200,
        outcome: "ok",
      });
    });
  });

  it.each(["stream", "generate"] as const)(
    "keeps the %s network failure when the caller cancels during retry backoff",
    async (mode) => {
      await withFixture(async (dir) => {
        const controller = new AbortController();
        const transport = vi.fn<typeof fetch>(async () => {
          throw Object.assign(new Error("synthetic connection reset"), { code: "ECONNRESET" });
        });
        const adapter = new TestAiSdkModelAdapter({
          registry: new TestProviderConfigFixture({
            providers: {
              fixture: { kind: "openai-compatible", apiKey: "fixture-key", baseURL: fixtureUrl },
            },
          }),
          debugDir: join(dir, "rollout"),
          env: { ZCODE_RUNTIME_ENV: "test" },
          transport,
          retry: { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 100, jitter: false },
        });
        const model = adapter.createModel({ providerId: "fixture", modelId: "model-a" });
        const sessionId = `retry-backoff-${mode}`;
        await expect(
          runWithModelInvocationContext(
            {
              metadata: { sessionId },
              statusSink: {
                publish(event) {
                  if (event.type === "model_retry_scheduled") controller.abort();
                },
              },
            },
            async () => {
              const input = {
                messages: [{ role: "user" as const, content: "fixture" }],
                abortSignal: controller.signal,
              };
              if (mode === "generate") {
                await model.generateText(input);
              } else {
                for await (const _event of model.streamText(input)) {
                  // 走真实 SDK 的错误和退避路径，但不使用真实网络。
                }
              }
            },
          ),
        ).rejects.toThrow();
        expect(controller.signal.aborted).toBe(true);
        expect(transport).toHaveBeenCalledTimes(1);
        const page = await vi.waitFor(async () => {
          const value = await readModelRequestRecords(dir, sessionId);
          expect(value.summary.requests).toBe(1);
          return value;
        });
        expect(page.records).toMatchObject([{ outcome: "failed", retry: false }]);
      });
    },
  );

  it.each([false, true])(
    "attributes a body read failure where already aborted = %s",
    async (alreadyAborted) => {
      const { recorder, rows, setTime } = recordingHarness();
      const caller = new AbortController();
      let reads = 0;
      const response = await recorder.wrap(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  if (reads++ === 0) controller.enqueue(new Uint8Array([1, 2]));
                  else controller.error(new Error("synthetic response interruption"));
                },
              },
              { highWaterMark: 0 },
            ),
          ),
        { encoding: "off" },
      )(fixtureUrl, { signal: caller.signal });
      const reader = response.body!.getReader();
      expect((await reader.read()).value).toEqual(new Uint8Array([1, 2]));
      setTime(25);
      if (alreadyAborted) caller.abort();
      await expect(reader.read()).rejects.toThrow("synthetic response interruption");
      caller.abort();
      setTime(125);
      await recorder.finish({ ok: false, cancelled: true });
      expect(rows).toMatchObject([
        {
          outcome: alreadyAborted ? "cancelled" : "failed",
          totalMs: 25,
          responseBytes: 2,
        },
      ]);
    },
  );

  it("projects only legacy channel labels by exact ID without writing them back", async () => {
    await withFixture(async (dir) => {
      const common = {
        startedAt: 1,
        model: "demo",
        encoding: "off",
        retry: false,
        outcome: "ok",
        totalMs: 10,
      } as const;
      await appendModelRequestRecords(join(dir, "rollout"), "legacy", [
        { ...common, id: randomUUID(), provider: "old" },
        { ...common, id: randomUUID(), provider: "old-2", providerName: "当时的渠道" },
        { ...common, id: randomUUID(), provider: "old-3", providerName: null },
        { ...common, id: randomUUID(), provider: "OLD" },
        { ...common, id: randomUUID(), provider: "old-4" },
      ]);
      const page = await readModelRequestRecords(dir, "legacy");
      const project = projectLegacyModelRequestProviderNames(
        page,
        new Map([
          ["old", "现在的渠道"],
          ["old-2", "已重命名"],
          ["old-3", "新名称"],
          ["old-4", "https://sensitive.invalid"],
        ]),
      );
      expect(
        Object.fromEntries(project.records.map((row) => [row.provider, row.providerName])),
      ).toEqual({
        old: "现在的渠道",
        "old-2": "当时的渠道",
        "old-3": null,
        OLD: undefined,
        "old-4": undefined,
      });
      expect(project.summary).toEqual(page.summary);
      const readAgain = await readModelRequestRecords(dir, "legacy");
      expect(readAgain.records.find((row) => row.provider === "old")?.providerName).toBeUndefined();
      expect(
        readAgain.records.every(
          (row) => row.sendMs === undefined && row.purpose === undefined && row.cacheHitRate === undefined,
        ),
      ).toBe(true);
    });
  });

  it("drops invalid persisted cache rates without dropping their records", async () => {
    await withFixture(async (dir) => {
      const cacheRates = [-0.2, 1.2, 1];
      await appendModelRequestRecords(
        join(dir, "rollout"),
        "cache-rates",
        cacheRates.map((cacheHitRate, startedAt) => ({
          id: randomUUID(),
          startedAt,
          provider: "fixture",
          model: "fixture",
          encoding: "off",
          retry: false,
          outcome: "ok",
          totalMs: 10,
          cacheHitRate,
        })),
      );
      const page = await readModelRequestRecords(dir, "cache-rates");
      expect(page.summary.requests).toBe(3);
      expect(page.records.map((row) => row.cacheHitRate)).toEqual([1, undefined, undefined]);
    });
  });

  it("keeps tied-time cursors stable across concurrent appends and a newer record", async () => {
    await withFixture(async (dir) => {
      const sessionId = "same-time-session";
      const rollout = join(dir, "rollout");
      const rows: ModelRequestRecord[] = Array.from({ length: 240 }, (_, index) => ({
        id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
        startedAt: 1000,
        totalMs: 1,
        provider: "fixture",
        model: "fixture",
        encoding: "gzip",
        outcome: "ok",
        retry: index % 5 === 0,
        originalBytes: 32,
        sentBytes: 16,
      }));
      await Promise.all(
        Array.from({ length: 48 }, (_, batch) =>
          appendModelRequestRecords(rollout, sessionId, rows.slice(batch * 5, batch * 5 + 5)),
        ),
      );
      const first = await readModelRequestRecords(dir, sessionId);
      expect(first.summary).toEqual({
        requests: 240,
        retries: 48,
        sentBytes: 3840,
        savedBytes: 3840,
      });
      const newest: ModelRequestRecord = { ...rows[1]!, id: randomUUID(), startedAt: 1001 };
      await appendModelRequestRecords(rollout, sessionId, [newest]);
      const second = await readModelRequestRecords(dir, sessionId, first.next);
      const third = await readModelRequestRecords(dir, sessionId, second.next);
      expect(third.next).toBeUndefined();
      expect([...first.records, ...second.records, ...third.records].map(({ id }) => id)).toEqual(
        rows
          .slice()
          .reverse()
          .map(({ id }) => id),
      );
      expect(second.summary).toEqual({
        requests: 241,
        retries: 48,
        sentBytes: 3856,
        savedBytes: 3856,
      });
      expect((await readModelRequestRecords(dir, sessionId)).records[0]?.id).toBe(newest.id);
    });
  });

  it("does not lose the first valid record appended after a truncated last line", async () => {
    await withFixture(async (dir) => {
      const rollout = join(dir, "rollout");
      const sessionId = "interrupted-record-session";
      const first: ModelRequestRecord = {
        id: randomUUID(),
        startedAt: 1,
        totalMs: 10,
        provider: "fixture",
        model: "fixture",
        encoding: "off",
        outcome: "ok",
        retry: false,
        originalBytes: 20,
        sentBytes: 20,
      };
      const second: ModelRequestRecord = { ...first, id: randomUUID(), startedAt: 2 };
      await appendModelRequestRecords(rollout, sessionId, [first]);
      expect((await readModelRequestRecords(dir, sessionId)).summary.incomplete).toBeUndefined();
      const filename = (await readdir(rollout))[0]!;
      await appendFile(join(rollout, filename), '{"id":"interrupted');
      await appendModelRequestRecords(rollout, sessionId, [second]);
      const page = await readModelRequestRecords(dir, sessionId);
      expect(page.records.map(({ id }) => id)).toEqual([second.id, first.id]);
      expect(page.summary).toMatchObject({ requests: 2, sentBytes: 40, incomplete: true });
    });
  });

  it("isolates session files, reads both modes, and pages with whole-session signed totals", async () => {
    await withFixture(async (dir) => {
      const makeRow = (startedAt: number): ModelRequestRecord => ({
        id: randomUUID(),
        startedAt,
        totalMs: 1,
        provider: "demo-provider",
        model: "demo-model",
        encoding: "gzip",
        outcome: "ok",
        retry: startedAt === 0,
        originalBytes: 4,
        sentBytes: 5,
      });
      const rows = Array.from({ length: 220 }, (_, i) => makeRow(i));
      const target = createModelRequestRecordTarget(join(dir, "rollout"), "session/a")!;
      await target.write(rows.slice(115).reverse());
      await appendModelRequestRecords(join(dir, "debug"), "session/a", rows.slice(0, 115));
      await appendModelRequestRecords(join(dir, "rollout"), "session-a", [makeRow(9000)]);
      const filename = (await readdir(join(dir, "debug")))[0]!;
      expect(filename).not.toContain("session");
      await appendFile(join(dir, "debug", filename), "{bad json\n");
      const first = await readModelRequestRecords(dir, "session/a");
      expect(first.records.map(({ startedAt }) => startedAt)).toEqual(
        Array.from({ length: 100 }, (_, i) => 219 - i),
      );
      const second = await readModelRequestRecords(dir, "session/a", first.next);
      const third = await readModelRequestRecords(dir, "session/a", second.next);
      expect(second.records[0]?.startedAt).toBe(119);
      expect(third.records.map(({ startedAt }) => startedAt)).toEqual(
        Array.from({ length: 20 }, (_, i) => 19 - i),
      );
      expect(third.next).toBeUndefined();
      expect(first.summary).toEqual({
        requests: 220,
        retries: 1,
        sentBytes: 1100,
        savedBytes: -220,
        incomplete: true,
      });
      expect(third.summary).toEqual(first.summary);
      expect((await readModelRequestRecords(dir, "session-a")).summary.requests).toBe(1);
      expect((await readModelRequestRecords(dir, "unrelated")).summary.requests).toBe(0);
      expect(await readFile(join(dir, "debug", filename), "utf8")).not.toContain("session/a");
    });
  });
});

import assert from "node:assert/strict";
import test from "node:test";
import { ModelConfig, ModelConfigRules } from "../../packages/provider/src/config/model-config.ts";
import { createProviderModelCatalogLister } from "../../packages/services/src/model-provider/providerModelCatalog.ts";

const identity = { providerId: "custom", modelId: "model" };

function resolveCapacity(contextWindow: number, max: number, smart: boolean) {
  const config = ModelConfig.fromData({
    properties: {
      contextWindow,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
    },
    optionSpecs: { maxOutputTokens: { max }, reasoningLevel: { values: ["disabled"], map: "{}" } },
  });
  const resolved = ModelConfigRules.empty()
    .setExact(identity.providerId, identity.modelId, config, smart)
    .resolve(identity);
  assert.equal(config.properties?.contextWindow, contextWindow);
  assert.equal(config.optionSpecs?.maxOutputTokens?.max, max);
  return [resolved.properties?.contextWindow, resolved.optionSpecs?.maxOutputTokens?.max];
}

test("智能容量上限不抬高小模型，也不改手动配置", () => {
  assert.deepEqual(resolveCapacity(1_000_000, 128_000, true), [400_000, 64_000]);
  assert.deepEqual(resolveCapacity(1_048_576, 32_000, true), [400_000, 32_000]);
  assert.deepEqual(resolveCapacity(999_999, 64_001, true), [999_999, 64_000]);
  assert.deepEqual(resolveCapacity(1_000_000, 128_000, false), [1_000_000, 128_000]);
});

test("目录只访问同一个配置地址，保留显式容量和用户鉴权覆盖", async () => {
  const calls: string[] = [];
  const list = createProviderModelCatalogLister({
    apiClient: {
      request: async (url, init) => {
        calls.push(String(url));
        assert.equal(init?.redirect, "error");
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic-override");
        if (calls.length === 1) return new Response(null, { status: 404 });
        return Response.json({
          data: [
            { id: "one", context_window: 1_048_576, max_output_tokens: 128_000 },
            { id: "one" },
            { id: "two", context_window: 0 },
          ],
        });
      },
    },
  });
  assert.deepEqual(
    await list({
      apiType: "openai-responses",
      baseUrl: "https://provider.example.test/custom/",
      apiKey: "synthetic-key",
      headers: { Authorization: "Bearer synthetic-override" },
    }),
    {
      success: true,
      source: "fallback",
      modelIds: ["one", "two"],
      metadata: { one: { contextWindow: 1_048_576, maxOutputTokens: 128_000 } },
    },
  );
  assert.deepEqual(calls, [
    "https://provider.example.test/custom/models",
    "https://provider.example.test/custom/v1/models",
  ]);
});

test("官方地址在调用网络前拒绝，已有 API 版本不重复拼接", async () => {
  const calls: string[] = [];
  const list = createProviderModelCatalogLister({
    apiClient: {
      request: async (url, init) => {
        calls.push(String(url));
        assert.equal(new Headers(init?.headers).get("x-api-key"), "synthetic-key");
        return Response.json({ data: [{ id: "one" }] });
      },
    },
  });
  const request = { apiType: "anthropic-messages", apiKey: "synthetic-key" } as const;
  assert.equal((await list({ ...request, baseUrl: "https://zcode.z.ai" })).success, false);
  assert.deepEqual(calls, []);
  assert.equal(
    (await list({ ...request, baseUrl: "https://provider.example.test/v1/" })).success,
    true,
  );
  assert.deepEqual(calls, ["https://provider.example.test/v1/models"]);
});

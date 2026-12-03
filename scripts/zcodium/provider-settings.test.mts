import assert from "node:assert/strict";
import test from "node:test";
import { ModelConfig, ModelConfigRules } from "../../packages/provider/src/config/model-config.ts";
import {
  decodeCurrentProviderConfigContent,
  decodeProviderConfigFile,
  encodeProviderConfigFile,
} from "../../packages/provider-node/src/provider-config-file-codec.ts";
import { createProviderModelCatalogLister } from "../../packages/services/src/model-provider/providerModelCatalog.ts";

function resolveCapacity(
  contextWindow: number,
  max: number,
  smart: boolean,
  modelId = "model",
) {
  const identity = { providerId: "custom", modelId };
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

test("GPT 智能容量使用 272K 硬上限", () => {
  assert.deepEqual(resolveCapacity(1_050_000, 128_000, true, "gpt-6.2-sol"), [272_000, 64_000]);
  assert.deepEqual(resolveCapacity(400_000, 32_000, true, "openai/gpt-5.3-codex"), [
    272_000, 32_000,
  ]);
  assert.deepEqual(resolveCapacity(200_000, 64_000, true, "GPT-4O"), [200_000, 64_000]);
  assert.deepEqual(resolveCapacity(1_050_000, 128_000, false, "gpt-6.2-sol"), [
    1_050_000, 128_000,
  ]);
});

const LEGACY_OPENAI_MODEL_IDS = [
  "gpt-6-astra",
  "gpt-5.6-terra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  "gpt-5.6",
  "gpt-5.4",
  "gpt-5.4-pro",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.3-codex",
] as const;

function legacyOpenAiPersonalConfig() {
  return {
    schemaVersion: 1,
    config: {
      providerOrder: ["openai", "openai-empty", "anthropic"],
      providerConfigRules: {
        providerRules: [
          {
            providerId: "openai",
            templateId: "openai",
            providerName: "OpenAI",
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: "synthetic" },
              api: { type: "openai-responses", baseUrl: "https://api.openai.com/v1" },
              personalModelIds: ["my-model"],
              modelOrder: ["gpt-5.4", "my-model"],
            },
          },
          {
            providerId: "openai-empty",
            templateId: "openai",
            providerName: "OpenAI Empty",
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: "synthetic" },
              api: { type: "openai-responses", baseUrl: "https://api.openai.com/v1" },
              personalModelIds: [],
            },
          },
          {
            providerId: "anthropic",
            templateId: "anthropic",
            providerName: "Anthropic",
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: "synthetic" },
              api: { type: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1" },
              personalModelIds: ["claude-test"],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  };
}

test("个人配置 v1→v2 只把存量 OpenAI 模板成员并入个人成员", () => {
  const decoded = decodeProviderConfigFile(legacyOpenAiPersonalConfig());
  const openai = decoded.providers.get("openai")!;
  assert.deepEqual(openai.personalModelIds, [
    "gpt-6-astra",
    "gpt-5.6-terra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-luna",
    "gpt-5.6",
    "gpt-5.4-pro",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5.3-codex",
    "gpt-5.4",
    "my-model",
  ]);
  assert.equal(openai.modelOrder, undefined);
  assert.deepEqual(decoded.providers.get("openai-empty")?.personalModelIds, [
    ...LEGACY_OPENAI_MODEL_IDS,
  ]);
  assert.deepEqual(decoded.providers.get("anthropic")?.personalModelIds, ["claude-test"]);

  const encoded = encodeProviderConfigFile(decoded);
  assert.equal(encoded.schemaVersion, 2);
  const roundTrip = decodeProviderConfigFile(encoded);
  assert.deepEqual(
    roundTrip.providers.get("openai")?.personalModelIds,
    openai.personalModelIds,
  );
});

test("已规范化的 provisioning 内容不再重复回填 OpenAI 存量成员", () => {
  const decoded = decodeCurrentProviderConfigContent({
    providerConfigRules: {
      providerRules: [
        {
          providerId: "openai",
          templateId: "openai",
          providerName: "OpenAI",
          config: {
            group: "standard-personal",
            access: { type: "api-key", apiKey: "synthetic" },
            api: { type: "openai-responses", baseUrl: "https://api.openai.com/v1" },
            personalModelIds: [],
          },
        },
      ],
    },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
  });
  assert.deepEqual(decoded.providers.get("openai")?.personalModelIds, []);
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

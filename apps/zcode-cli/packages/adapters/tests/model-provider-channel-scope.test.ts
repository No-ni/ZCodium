import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compileModelOptionMaps } from "@zcode/model-option-map";
import {
  ProviderConfigMap,
  ProviderConfigResolver,
  parsePersonalModelConfigRules,
  parsePersonalProviderConfigMap,
  parseZCodeBuiltinModelConfigRules,
  parseZCodeBuiltinProviderConfigRules,
} from "@zcode/provider";

const BUILTIN_CONFIG = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../../../config/provider/zcode-builtin.json", import.meta.url)),
    "utf8",
  ),
) as {
  config: {
    providerConfigRules: unknown;
    modelConfigRules: unknown;
  };
};

function createResolution(personalProviders: unknown, personalModels: unknown) {
  const { providers, providerTemplates } = parseZCodeBuiltinProviderConfigRules(
    BUILTIN_CONFIG.config.providerConfigRules,
  );
  return new ProviderConfigResolver().resolve({
    zcodeBuiltinProviders: providers,
    zcodeBuiltinProviderTemplates: providerTemplates,
    personalProviders: parsePersonalProviderConfigMap(personalProviders),
    zcodeBuiltinModelRules: parseZCodeBuiltinModelConfigRules(
      BUILTIN_CONFIG.config.modelConfigRules,
    ),
    personalModels: parsePersonalModelConfigRules(personalModels),
    accountProviders: new ProviderConfigMap(),
  });
}

function providerRule(input: {
  providerId: string;
  templateId?: string;
  baseUrl: string;
  modelIds: readonly string[];
}) {
  return {
    providerId: input.providerId,
    ...(input.templateId ? { templateId: input.templateId } : {}),
    providerName: input.providerId,
    config: {
      group: "standard-personal",
      access: { type: "api-key", apiKey: "test-key" },
      api: { type: "openai-chat-completions", baseUrl: input.baseUrl },
      personalModelIds: [...input.modelIds],
    },
  };
}

function chatRequestFields(
  config: {
    optionSpecs: {
      reasoningLevel: { map?: string };
      maxOutputTokens: { map?: string };
    };
  },
  reasoningLevel: string,
) {
  const maps = compileModelOptionMaps({
    reasoningLevel: { map: config.optionSpecs.reasoningLevel.map! },
    maxOutputTokens: { map: config.optionSpecs.maxOutputTokens.map! },
  });
  return maps.apply({}, { reasoningLevel, maxOutputTokens: 8192 });
}

describe("Model Provider 渠道级思考字段兜底", () => {
  it("自定义渠道只使用 chat 协议标准字段，不套用同名官方模型字段", () => {
    const resolution = createResolution(
      {
        providerRules: [
          providerRule({
            providerId: "third-party",
            baseUrl: "https://third-party.example/v1",
            modelIds: ["glm-4.6", "kimi-k2.6", "qwen3.5-plus", "deepseek-v4-flash"],
          }),
        ],
      },
      { providerModelRules: [], manualProviderModelRules: [] },
    );

    const provider = resolution.resolvedProviders.find(
      (candidate) => candidate.providerId === "third-party",
    );
    expect(provider).toMatchObject({ officialChannel: false, templateChannel: false });

    for (const model of provider?.models ?? []) {
      expect(chatRequestFields(model.config, "enabled")).toEqual({
        reasoning_effort: "high",
        max_completion_tokens: 8192,
      });
      expect(chatRequestFields(model.config, "disabled")).toEqual({
        max_completion_tokens: 8192,
      });
    }
  });

  it("官方模板实例端点未变时继续使用厂商合同", () => {
    const resolution = createResolution(
      {
        providerRules: [
          providerRule({
            providerId: "zai-standard-api-second",
            templateId: "zai-standard-api",
            baseUrl: "https://api.z.ai/api/paas/v4",
            modelIds: ["GLM-4.6"],
          }),
        ],
      },
      { providerModelRules: [], manualProviderModelRules: [] },
    );

    const provider = resolution.resolvedProviders.find(
      (candidate) => candidate.providerId === "zai-standard-api-second",
    );
    expect(provider).toMatchObject({ officialChannel: true, templateChannel: true });

    const model = provider?.models.find((candidate) => candidate.modelId === "GLM-4.6");
    expect(chatRequestFields(model!.config, "enabled")).toMatchObject({
      thinking: { type: "enabled" },
      enable_thinking: true,
      reasoning_effort: "high",
      reasoning: { effort: "high" },
    });
  });

  it("个人显式 Map 仍覆盖协议标准兜底", () => {
    const resolution = createResolution(
      {
        providerRules: [
          providerRule({
            providerId: "third-party-custom-map",
            baseUrl: "https://third-party.example/v1",
            modelIds: ["glm-4.6"],
          }),
        ],
      },
      {
        providerModelRules: [
          {
            providerId: "third-party-custom-map",
            modelId: "glm-4.6",
            config: {
              enabled: true,
              properties: {
                contextWindow: 128_000,
                inputFormat: {
                  supportsText: true,
                  supportsImage: false,
                  supportsVideo: false,
                  supportsAudio: false,
                  supportsPdf: false,
                },
                outputFormat: { supportsText: true },
                supportsToolCall: true,
                supportsJsonSchemaOutput: false,
                supportsNativeWebSearch: false,
                supportsMidConversationSystem: false,
                requiresMfjsToolSchema: false,
              },
              optionSpecs: {
                reasoningLevel: {
                  values: ["disabled", "enabled"],
                  map: '{"enable_thinking": reasoningLevel == "enabled"}',
                },
                maxOutputTokens: {
                  max: 8192,
                  map: '{"max_tokens": maxOutputTokens}',
                },
              },
            },
          },
        ],
        manualProviderModelRules: [],
      },
    );

    const model = resolution.resolvedProviders
      .find((candidate) => candidate.providerId === "third-party-custom-map")
      ?.models.find((candidate) => candidate.modelId === "glm-4.6");
    expect(model?.config.optionSpecs.reasoningLevel.map).toBe(
      '{"enable_thinking": reasoningLevel == "enabled"}',
    );
    expect(model?.config.optionSpecs.maxOutputTokens.map).toBe(
      '{"max_tokens": maxOutputTokens}',
    );
  });

  it("旧 Release 缺少协议层时保持模型级规则，不因自定义渠道降级丢字段", () => {
    const legacyRules = parseZCodeBuiltinModelConfigRules({
      modelRules: [],
      modelApiRules: [
        {
          modelMatch: ".*",
          apiTypeMatch: "openai-chat-completions",
          config: {
            optionSpecs: {
              reasoningLevel: { map: '{"thinking": {"type": "enabled"}}' },
            },
          },
        },
      ],
      providerSiteRules: [],
      templateModelRules: [],
      builtinProviderModelRules: [],
    });
    const config = legacyRules.resolve({
      providerId: "third-party",
      modelId: "glm-4.6",
      apiType: "openai-chat-completions",
      baseUrl: "https://third-party.example/v1",
      officialChannel: false,
      templateChannel: false,
    });
    expect(config.optionSpecs.reasoningLevel.map).toBe('{"thinking": {"type": "enabled"}}');
    expect(legacyRules.toZCodeBuiltinJSON().protocolRules).toEqual([]);
  });
});

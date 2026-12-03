import { z } from "zod";
import { modelSelectionSchema } from "@zcode/shared/model-selection";
import { completeModelConfigDataSchema, modelConfigDataSchema } from "@zcode/shared/model-config";
import {
  parsePersonalModelConfigRules,
  parsePersonalProviderConfigMap,
  extractManualModelConfig,
  manualModelConfigSchema,
  resolveOwnedOrder,
  type ProviderConfigLayerUpdate,
} from "@zcode/provider";

const CURRENT_SCHEMA_VERSION = 2 as const;

/**
 * revision 44 的 OpenAI 模板成员。
 *
 * ZCodium 定制点：模板不再预置模型。为了让升级前的实例继续显示原成员，
 * v1→v2 只把这一份历史名单并入个人成员；新建实例不经过该迁移。
 */
const LEGACY_OPENAI_TEMPLATE_MODEL_IDS = Object.freeze([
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
] as const);

type ProviderConfigFileMigration = (input: unknown) => unknown;

const migrations: ReadonlyMap<number, ProviderConfigFileMigration> = new Map([
  [1, migrateV1ToV2],
]);

const storedProviderConfigSchema = z
  .object({
    schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
    config: z
      .object({
        providerOrder: z.array(z.string().min(1)).optional(),
        providerConfigRules: z.unknown(),
        modelConfigRules: z.unknown(),
        defaultModelSelection: modelSelectionSchema.optional(),
      })
      .strict(),
  })
  .strict();

export class UnsupportedProviderConfigVersionError extends Error {
  readonly version: number | null;

  constructor(message: string, version: number | null) {
    super(message);
    this.name = "UnsupportedProviderConfigVersionError";
    this.version = version;
  }
}

export function decodeProviderConfigFile(input: unknown): ProviderConfigLayerUpdate {
  let candidate = input;
  let version = readSchemaVersion(candidate);
  if (version === null) {
    throw new UnsupportedProviderConfigVersionError("Provider Config 缺少 schemaVersion", null);
  }
  if (version > CURRENT_SCHEMA_VERSION) {
    throw new UnsupportedProviderConfigVersionError(
      `Provider Config schemaVersion ${version} 高于当前支持的 ${CURRENT_SCHEMA_VERSION}`,
      version,
    );
  }
  while (version < CURRENT_SCHEMA_VERSION) {
    const migration = migrations.get(version);
    if (!migration) {
      throw new UnsupportedProviderConfigVersionError(
        `缺少 Provider Config schemaVersion ${version} 到 ${version + 1} 的迁移器`,
        version,
      );
    }
    candidate = migration(candidate);
    const nextVersion = requireSchemaVersion(candidate);
    if (nextVersion !== version + 1) {
      throw new Error(
        `Provider Config 迁移器必须从 schemaVersion ${version} 迁移到 ${version + 1}`,
      );
    }
    version = nextVersion;
  }
  const parsed = storedProviderConfigSchema.parse(candidate);
  return Object.freeze({
    providers: parsePersonalProviderConfigMap(parsed.config.providerConfigRules),
    models: parsePersonalModelConfigRules(
      normalizeLegacyManualRules(parsed.config.modelConfigRules),
    ),
    providerOrder: parsed.config.providerOrder,
    ...(parsed.config.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: parsed.config.defaultModelSelection }),
  });
}

const legacyCompleteManualSchema = completeModelConfigDataSchema.extend({
  enabled: modelConfigDataSchema.shape.enabled,
});

// 旧编辑器曾把 MFJS 当作手动必填项；隐藏后仅在文件边界识别旧合法形状，
// 提取现行可编辑字段，避免整个个人配置加载失败或继续冻结系统能力。
const legacyEditableManualSchema = manualModelConfigSchema.extend({
  properties: manualModelConfigSchema.shape.properties.extend({
    requiresMfjsToolSchema:
      completeModelConfigDataSchema.shape.properties.shape.requiresMfjsToolSchema,
  }),
});

function normalizeLegacyManualRules(input: unknown): unknown {
  if (!isRecord(input) || !Array.isArray(input.manualProviderModelRules)) return input;
  return {
    ...input,
    manualProviderModelRules: input.manualProviderModelRules.map((rule: unknown) => {
      if (!isRecord(rule) || manualModelConfigSchema.safeParse(rule.config).success) return rule;
      // 仅识别旧完整形状，不把未知/损坏配置通过删字段伪装成成功；公共写入入口仍严格拒绝隐藏叶子。
      const legacy = z
        .union([legacyCompleteManualSchema, legacyEditableManualSchema])
        .safeParse(rule.config);
      return legacy.success ? { ...rule, config: extractManualModelConfig(legacy.data) } : rule;
    }),
  };
}

function migrateV1ToV2(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const config = isRecord(input.config) ? input.config : undefined;
  const providerConfigRules =
    config && isRecord(config.providerConfigRules) ? config.providerConfigRules : undefined;
  const providerRules =
    providerConfigRules && Array.isArray(providerConfigRules.providerRules)
      ? providerConfigRules.providerRules
      : undefined;
  if (!config || !providerConfigRules || !providerRules) {
    return { ...input, schemaVersion: CURRENT_SCHEMA_VERSION };
  }
  return {
    ...input,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    config: {
      ...config,
      providerConfigRules: {
        ...providerConfigRules,
        providerRules: providerRules.map(migrateLegacyOpenAiProviderRule),
      },
    },
  };
}

function migrateLegacyOpenAiProviderRule(rule: unknown): unknown {
  if (!isRecord(rule) || rule.templateId !== "openai") return rule;
  const config = rule.config;
  if (!isRecord(config)) return rule;
  const personalModelIds = readModelIdArray(config.personalModelIds);
  const modelOrder = readModelIdArray(config.modelOrder);
  // 损坏的数组交给后续 Schema 报错，不在迁移里静默丢弃用户数据。
  if (personalModelIds === undefined || modelOrder === undefined) return rule;
  // 按升级前的 Builtin + Personal + modelOrder 有效顺序冻结到 personalModelIds；
  // 迁移后模板不再提供成员，modelOrder 已没有归属，删除避免下一次写入重排。
  const effectiveModelIds = resolveOwnedOrder(
    LEGACY_OPENAI_TEMPLATE_MODEL_IDS,
    personalModelIds,
    modelOrder,
  );
  const nextConfig: Record<string, unknown> = {
    ...config,
    personalModelIds: [...effectiveModelIds],
  };
  delete nextConfig.modelOrder;
  return { ...rule, config: nextConfig };
}

function readModelIdArray(value: unknown): readonly string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((modelId) => typeof modelId === "string")) {
    return undefined;
  }
  return value;
}

/** 已规范化的当前版本内容（如 provisioning 信封）不经过历史文件迁移。 */
export function decodeCurrentProviderConfigContent(config: unknown): ProviderConfigLayerUpdate {
  return decodeProviderConfigFile({ schemaVersion: CURRENT_SCHEMA_VERSION, config });
}

export function encodeProviderConfigFile(update: ProviderConfigLayerUpdate) {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    config: {
      ...(update.providerOrder === undefined ? {} : { providerOrder: update.providerOrder }),
      providerConfigRules: { providerRules: update.providers.toJSON() },
      modelConfigRules: update.models.toPersonalJSON(),
      ...(update.defaultModelSelection === undefined
        ? {}
        : { defaultModelSelection: update.defaultModelSelection }),
    },
  };
}

function readSchemaVersion(input: unknown): number | null {
  if (!isRecord(input) || !("schemaVersion" in input)) return null;
  const version = input.schemaVersion;
  if (!Number.isInteger(version) || (version as number) < 0) {
    throw new UnsupportedProviderConfigVersionError(
      "Provider Config schemaVersion 必须是非负整数",
      null,
    );
  }
  return version as number;
}

function requireSchemaVersion(input: unknown): number {
  const version = readSchemaVersion(input);
  if (version === null) {
    throw new UnsupportedProviderConfigVersionError(
      "Provider Config 迁移器必须产生版本化文件",
      null,
    );
  }
  return version;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

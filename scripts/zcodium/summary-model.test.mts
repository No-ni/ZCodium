import assert from "node:assert/strict";
import test from "node:test";
import { resolveSummaryModelPreference } from "../../packages/shared/src/model-selection.ts";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
} from "../../packages/shared/src/validationAppSettings.ts";
import { zcodeSessionRuntimePreferencesResultSchema } from "../../packages/shared/src/zcode-protocol/index.ts";

const summary = { providerId: "private", modelId: "summary" };

test("the saved settings, patch and Host protocol preserve each explicit field and null", () => {
  const legacy = { ...summary, options: { reasoningLevel: "low" } };
  const memory = { providerId: "private", modelId: "memory" };
  for (const patch of [
    {},
    { summaryModelSelection: null },
    { summaryModelSelection: legacy },
    {
      summaryModelSelection: legacy,
      titleSummaryModelSelection: null,
      memorySummaryModelSelection: memory,
    },
  ]) {
    assert.deepEqual(appSettingsPatchSchema.parse(patch), patch);
    for (const parsed of [
      appSettingsSchema.parse(patch),
      zcodeSessionRuntimePreferencesResultSchema.parse({
        nativeSearchEnhancementsEnabled: true,
        ...patch,
      }),
    ]) {
      assert.equal(
        resolveSummaryModelPreference(parsed, "title")?.modelId,
        patch.titleSummaryModelSelection === null
          ? undefined
          : patch.summaryModelSelection?.modelId,
      );
      assert.deepEqual(
        resolveSummaryModelPreference(parsed, "memory"),
        patch.memorySummaryModelSelection ?? patch.summaryModelSelection ?? null,
      );
      assert.deepEqual(parsed.titleSummaryModelSelection, patch.titleSummaryModelSelection);
    }
  }
  for (const key of [
    "summaryModelSelection",
    "titleSummaryModelSelection",
    "memorySummaryModelSelection",
  ]) {
    assert.equal(
      appSettingsPatchSchema.safeParse({ [key]: { modelId: "summary" } }).success,
      false,
    );
    assert.equal(
      zcodeSessionRuntimePreferencesResultSchema.safeParse({
        nativeSearchEnhancementsEnabled: true,
        [key]: { modelId: "summary" },
      }).success,
      false,
    );
  }
});

test("clearing one of the two inherited choices leaves the other legacy value and options intact", () => {
  const legacy = { ...summary, options: { reasoningLevel: "low" } };
  const choices = { summaryModelSelection: legacy, memorySummaryModelSelection: null };
  assert.deepEqual(resolveSummaryModelPreference(choices, "title"), legacy);
  assert.equal(resolveSummaryModelPreference(choices, "memory"), null);
});

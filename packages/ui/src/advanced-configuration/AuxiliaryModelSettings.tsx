import { useId, useMemo, useState } from "react";
import { completeNewModelSelection } from "@zcode/provider";
import {
  resolveSummaryModelPreference,
  type ModelSelection,
  type SummaryModelPurpose,
} from "@zcode/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { resolveModelThoughtOption } from "@/lib/modelThoughtOption.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import type { AuxiliaryModelSettingsProps } from "./contract.js";

const PURPOSES = ["title", "memory"] as const;

export function AuxiliaryModelSettings({ preferences, view, save }: AuxiliaryModelSettingsProps) {
  const { intl } = useZCodeIntl();
  const headingId = useId();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const models = useMemo(
    () =>
      view?.providers
        .filter((provider) => provider.config.access?.type === "api-key")
        .flatMap((provider) =>
          provider.models.map(({ modelId }) => ({
            value: encodeCustomModelValue(provider.providerId, modelId),
            name: `${provider.providerName ?? provider.providerId} / ${modelId}`,
          })),
        ) ?? [],
    [view],
  );

  async function commit(purpose: SummaryModelPurpose, selection: ModelSelection | null) {
    setSaving(true);
    setSaveError(false);
    try {
      await save(purpose, selection);
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <div>
        <h2 id={headingId} className="text-ui-lg font-semibold">
          {intl.formatMessage({ id: "settings.advancedConfiguration.models.title" })}
        </h2>
        <p className="mt-1 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.advancedConfiguration.models.description" })}
        </p>
      </div>
      {PURPOSES.map((purpose) => (
        <SettingsGroupCard key={purpose}>
          <SummaryModelPicker
            purpose={purpose}
            models={models}
            selection={resolveSummaryModelPreference(preferences, purpose)}
            view={view}
            disabled={saving}
            onSave={(selection) => void commit(purpose, selection)}
          />
        </SettingsGroupCard>
      ))}
      {saveError ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {intl.formatMessage({ id: "settings.advancedConfiguration.models.saveFailed" })}
        </p>
      ) : null}
    </section>
  );
}

function SummaryModelPicker({
  purpose,
  models,
  selection,
  view,
  disabled,
  onSave,
}: {
  purpose: SummaryModelPurpose;
  models: readonly { value: string; name: string }[];
  selection: ModelSelection | null;
  view: AuxiliaryModelSettingsProps["view"];
  disabled: boolean;
  onSave: (selection: ModelSelection | null) => void;
}) {
  const { intl } = useZCodeIntl();
  const modelLabel = intl.formatMessage({
    id: `settings.advancedConfiguration.models.${purpose}Label`,
  });
  const reasoningLabel = intl.formatMessage({
    id: "settings.advancedConfiguration.models.reasoning",
  });
  const selectedValue = selection
    ? encodeCustomModelValue(selection.providerId, selection.modelId)
    : "follow";
  const selectedExists = models.some(({ value }) => value === selectedValue);
  const reasoning =
    selectedExists && selection && view
      ? resolveModelThoughtOption({
          modelSelectionView: view,
          ...selection,
          currentValue: selection.options?.reasoningLevel,
        })
      : null;
  return (
    <>
      <SettingsRow
        label={modelLabel}
        control={
          <Select
            value={selectedValue}
            disabled={disabled || (!view && !selection)}
            onValueChange={(value) => {
              if (value === "follow") {
                onSave(null);
                return;
              }
              const decoded = decodeCustomModelValue(value);
              if (!view || !decoded?.modelName || !models.some((model) => model.value === value))
                return;
              const next = completeNewModelSelection(view, {
                providerId: decoded.providerId,
                modelId: decoded.modelName,
              });
              if (next) onSave(next);
            }}
          >
            <SelectTrigger
              aria-label={modelLabel}
              data-testid={`settings-${purpose}-summary-model`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="follow" data-testid={`settings-${purpose}-summary-default`}>
                {intl.formatMessage({ id: "settings.advancedConfiguration.models.default" })}
              </SelectItem>
              {selection && !selectedExists ? (
                <SelectItem value={selectedValue} disabled>
                  {selection.modelId}
                </SelectItem>
              ) : null}
              {models.map(({ name, value }) => (
                <SelectItem key={value} value={value}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {selection && reasoning?.options?.some(({ value }) => value !== "disabled") ? (
        <SettingsRow
          label={reasoningLabel}
          control={
            <Select
              value={String(reasoning.currentValue ?? "")}
              disabled={disabled}
              onValueChange={(value) => {
                if (reasoning.options?.some((option) => option.value === value)) {
                  onSave({ ...selection, options: { reasoningLevel: value } });
                }
              }}
            >
              <SelectTrigger
                aria-label={`${modelLabel} · ${reasoningLabel}`}
                data-testid={`settings-${purpose}-summary-reasoning`}
              >
                <SelectValue placeholder={reasoningLabel} />
              </SelectTrigger>
              <SelectContent>
                {reasoning.options.map((level) => (
                  <SelectItem key={level.value} value={level.value}>
                    {level.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      ) : null}
    </>
  );
}

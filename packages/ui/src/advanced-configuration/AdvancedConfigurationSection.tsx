import { useId, useState } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  DEFAULT_MODEL_IMAGE_POLICY,
  modelImagePolicySchema,
  type ModelImagePolicy,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { AuxiliaryModelSettings } from "./AuxiliaryModelSettings.js";
import type { AdvancedConfigurationProps } from "./contract.js";

const GROUPS = [
  {
    title: "single",
    fields: [
      { name: "imageKb", unit: "KB" },
      { name: "longestEdge", unit: "px" },
    ],
  },
  {
    title: "request",
    fields: [
      { name: "totalMb", unit: "MB" },
      { name: "maxImages", unit: "" },
      { name: "evictBatch", unit: "" },
      { name: "evictAfterIdleSteps", unit: "" },
    ],
  },
] as const;

type Draft = Record<keyof ModelImagePolicy, string>;

function toDraft(policy: ModelImagePolicy): Draft {
  return {
    imageKb: String(policy.imageKb),
    longestEdge: String(policy.longestEdge),
    totalMb: String(policy.totalMb),
    maxImages: String(policy.maxImages),
    evictBatch: String(policy.evictBatch),
    evictAfterIdleSteps: String(policy.evictAfterIdleSteps),
  };
}

export function AdvancedConfigurationSection({
  ready,
  policy,
  apply,
  auxiliaryModels,
}: AdvancedConfigurationProps) {
  const { intl } = useZCodeIntl();
  const current = policy ?? DEFAULT_MODEL_IMAGE_POLICY;
  if (!ready) return <p>{intl.formatMessage({ id: "common.loading" })}</p>;
  return (
    <div className="space-y-8">
      <ImageProcessingSection
        key={JSON.stringify(toDraft(current))}
        policy={current}
        apply={apply}
      />
      <AuxiliaryModelSettings {...auxiliaryModels} />
    </div>
  );
}

function ImageProcessingSection({
  policy,
  apply,
}: {
  policy: ModelImagePolicy;
  apply: AdvancedConfigurationProps["apply"];
}) {
  const { intl } = useZCodeIntl();
  const formId = useId();
  const [draft, setDraft] = useState(() => toDraft(policy));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const value = modelImagePolicySchema.safeParse({
    imageKb: Number(draft.imageKb),
    longestEdge: Number(draft.longestEdge),
    totalMb: Number(draft.totalMb),
    maxImages: Number(draft.maxImages),
    evictBatch: Number(draft.evictBatch),
    evictAfterIdleSteps: draft.evictAfterIdleSteps === "" ? NaN : Number(draft.evictAfterIdleSteps),
  });
  const dirty = GROUPS.some(({ fields }) =>
    fields.some(({ name }) => draft[name] !== String(policy[name])),
  );
  const error = saveError ? "saveError" : dirty && !value.success ? "invalid" : null;
  const label = (id: string) =>
    intl.formatMessage({ id: "settings.advancedConfiguration.images." + id });

  return (
    <form
      className="space-y-4"
      data-testid="settings-image-processing"
      noValidate
      aria-labelledby={formId}
      onSubmit={async (event) => {
        event.preventDefault();
        if (!value.success || saving || !dirty) return;
        setSaving(true);
        setSaveError(false);
        try {
          await apply(value.data);
        } catch {
          setSaveError(true);
        } finally {
          setSaving(false);
        }
      }}
    >
      <div>
        <h2 id={formId} className="text-ui-lg font-semibold">
          {label("title")}
        </h2>
        <p className="mt-1 text-ui-sm text-foreground-subtle">{label("description")}</p>
      </div>
      {GROUPS.map((group) => (
        <section key={group.title} aria-label={label(group.title)}>
          <h3 className="mb-2 text-ui-base font-medium">{label(group.title)}</h3>
          <SettingsGroupCard>
            {group.fields.map(({ name, unit }) => {
              const id = formId + "-" + name;
              return (
                <SettingsRow
                  key={name}
                  label={<label htmlFor={id}>{label(name)}</label>}
                  control={
                    <>
                      <Input
                        id={id}
                        data-testid={"image-policy-" + name}
                        type="number"
                        className="w-28 max-w-full"
                        value={draft[name]}
                        min={name === "evictAfterIdleSteps" ? 0 : name === "totalMb" ? 0.1 : 1}
                        max={name === "evictAfterIdleSteps" ? 200 : undefined}
                        step={name === "totalMb" ? "any" : 1}
                        disabled={saving}
                        onChange={(event) => {
                          const text = event.currentTarget.value;
                          setDraft((current) => ({ ...current, [name]: text }));
                          setSaveError(false);
                        }}
                      />
                      {unit && (
                        <span className="w-7 text-ui-sm text-foreground-subtle">{unit}</span>
                      )}
                    </>
                  }
                />
              );
            })}
          </SettingsGroupCard>
        </section>
      ))}
      <p className="text-ui-sm text-foreground-subtle">{label("notice")}</p>
      {error && (
        <p role="alert" className="text-ui-sm text-destructive">
          {label(error)}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={saving}
          onClick={() => {
            setDraft(toDraft(DEFAULT_MODEL_IMAGE_POLICY));
            setSaveError(false);
          }}
        >
          {label("reset")}
        </Button>
        <Button type="submit" disabled={!dirty || !value.success || saving}>
          {saving ? intl.formatMessage({ id: "common.saving" }) : label("apply")}
        </Button>
      </div>
    </form>
  );
}

import type { ModelSelectionView } from "@zcode/provider";
import type {
  ModelImagePolicy,
  ModelSelection,
  SummaryModelPreferences,
  SummaryModelPurpose,
} from "@zcode/shared";

export interface AuxiliaryModelSettingsProps {
  preferences: SummaryModelPreferences;
  view: ModelSelectionView | null;
  save(purpose: SummaryModelPurpose, selection: ModelSelection | null): Promise<void>;
}

export interface AdvancedConfigurationProps {
  ready: boolean;
  policy?: ModelImagePolicy;
  apply(policy: ModelImagePolicy): Promise<void>;
  auxiliaryModels: AuxiliaryModelSettingsProps;
}

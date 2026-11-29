import type { AdvancedConfigurationProps } from "./contract.js";

export const advancedConfigurationExample: AdvancedConfigurationProps = {
  ready: true,
  async apply() {},
  auxiliaryModels: { preferences: {}, view: null, async save() {} },
};

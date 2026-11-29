import {
  TID_SETTINGS_MEMORY_SWITCH,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  clickTestIdByWebDriver,
  pinE2ELocale,
  readSettings,
  seedSettings,
} from "#e2e/helpers/desktop-app";
import { restartIntoWorkspace, seedReplayProvider } from "#e2e/helpers/model-provider-restart";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

const providerId = "e2e-summary-models";
const legacy = { providerId, modelId: "E2E_SUMMARY_LEGACY", options: { reasoningLevel: "high" } };
const titleModel = "E2E_SUMMARY_TITLE";
const memoryModel = "E2E_SUMMARY_MEMORY";
const control = (id: string) => $(`[data-testid="${id}"]`);
type Purpose = "title" | "memory";

async function openSettings(section: "memory" | "advancedConfiguration") {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
  await control(TID_SETTINGS_PAGE).waitForDisplayed();
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, section));
}

async function chooseModel(purpose: Purpose, model: string) {
  await clickTestIdByWebDriver(`settings-${purpose}-summary-model`);
  const option = await $(`//*[@role="option" and contains(., "${model}")]`);
  await option.waitForDisplayed();
  await option.click();
}

async function expectModel(purpose: Purpose, text: string) {
  const trigger = control(`settings-${purpose}-summary-model`);
  await trigger.waitForDisplayed();
  await browser.waitUntil(async () => (await trigger.getText()).includes(text));
}

// ZC4-SUM-01 的设置交互部分：不发送模型请求；Agent 路由由 CLI 假模型套件验证。
describe("高级配置中的独立辅助模型", () => {
  before(async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    await restartIntoWorkspace({
      async afterElectronProcessExit() {
        await seedReplayProvider({
          id: providerId,
          name: "E2E Auxiliary Models",
          baseURL: "http://127.0.0.1:1/v1",
          apiKey: "e2e-placeholder-not-a-key",
          models: [legacy.modelId, titleModel, memoryModel].map((id) => ({
            id,
            reasoningLevel: { values: ["low", "high"], map: "{}" },
          })),
        });
        await seedSettings({ summaryModelSelection: legacy });
      },
    });
    await pinE2ELocale("en-US");
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("inherits the legacy value and persists each purpose independently", async () => {
    await openSettings("memory");
    await control(TID_SETTINGS_MEMORY_SWITCH).waitForDisplayed();
    expect(await control("settings-summary-model").isExisting()).toBe(false);
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "advancedConfiguration"));
    for (const purpose of ["title", "memory"] as const) {
      await expectModel(purpose, legacy.modelId);
      const reasoning = control(`settings-${purpose}-summary-reasoning`);
      await reasoning.waitForDisplayed();
      expect(await reasoning.getText()).toContain("high");
    }
    await chooseModel("title", titleModel);
    await expectModel("title", titleModel);
    await expectModel("memory", legacy.modelId);
    await chooseModel("memory", memoryModel);
    await expectModel("memory", memoryModel);
    await clickTestIdByWebDriver("settings-memory-summary-reasoning");
    await $('//*[@role="option" and normalize-space(.)="low"]').click();
    await browser.waitUntil(
      async () =>
        (await readSettings()).memorySummaryModelSelection?.options?.reasoningLevel === "low",
    );
    expect(await control("settings-title-summary-reasoning").getText()).toContain("high");
    await clickTestIdByWebDriver("settings-title-summary-model");
    await control("settings-title-summary-default").click();
    await expectModel("title", "Use default");
    expect(await control("settings-title-summary-reasoning").isExisting()).toBe(false);
    expect(await readSettings()).toMatchObject({
      summaryModelSelection: legacy,
      titleSummaryModelSelection: null,
      memorySummaryModelSelection: {
        providerId,
        modelId: memoryModel,
        options: { reasoningLevel: "low" },
      },
    });
    await restartIntoWorkspace();
    await pinE2ELocale("en-US");
    await openSettings("advancedConfiguration");
    await expectModel("title", "Use default");
    await expectModel("memory", memoryModel);
  });
});

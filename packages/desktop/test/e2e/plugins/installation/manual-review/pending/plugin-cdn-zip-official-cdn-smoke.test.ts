import { ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID } from "@zcode/shared";
import {
  capturePluginManualReview,
  clickPluginControl,
  getPluginOverview,
  openPluginCard,
  openPluginSettings,
  requirePluginManualReview,
} from "#e2e/helpers/plugin-management-lifecycle";

const OFFICIAL_CDN_SMOKE_TIMEOUT_MS = 240000;

// 生产目录独立变更，旧 example-plugin 已不在目录中，不挑任意生产插件做安装测试。
describe("PLM-LC-007b Desktop real official CDN catalogue smoke", () => {
  it("刷新公开市场并浏览新增插件，不改变已安装插件", async function () {
    this.timeout(OFFICIAL_CDN_SMOKE_TIMEOUT_MS);
    requirePluginManualReview();

    const before = await getPluginOverview();
    const known = new Set(before.availablePlugins.map((plugin) => plugin.id));
    await openPluginSettings();
    await clickPluginControl("plugin-store-refresh");

    let remotePluginId: string | undefined;
    await browser.waitUntil(
      async () => {
        const overview = await getPluginOverview();
        for (const plugin of overview.availablePlugins) {
          if (
            plugin.marketplace !== ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID ||
            plugin.installed ||
            known.has(plugin.id)
          )
            continue;
          const card = await $(`[data-testid="plugin-store-card"][data-plugin-id="${plugin.id}"]`);
          if (await card.isDisplayed()) {
            remotePluginId = plugin.id;
            return true;
          }
        }
        return false;
      },
      { timeout: 180000, timeoutMsg: "没有找到从现网目录加载的可见插件卡片" },
    );
    if (!remotePluginId) throw new Error("Official marketplace has no visible remote entry");
    await openPluginCard(remotePluginId);
    await capturePluginManualReview("PLM-LC-007b", "real-official-cdn-detail");
    const after = await getPluginOverview();
    expect(after.installedPlugins.map((plugin) => plugin.id).sort()).toEqual(
      before.installedPlugins.map((plugin) => plugin.id).sort(),
    );
  });
});

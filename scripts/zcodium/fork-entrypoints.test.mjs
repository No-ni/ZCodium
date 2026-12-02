import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  resolveDesktopProductIdentity,
  resolveWindowsAppUserModelIdForFlavor,
} from "../../packages/desktop/scripts/desktop-product-identity.mjs";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("桌面正式版、预览版与开发版使用独立的 ZCodium 身份", () => {
  const production = resolveDesktopProductIdentity({ ZCODE_ENV: "production" });
  const preview = resolveDesktopProductIdentity({
    ZCODE_ENV: "production",
    ZCODE_PREVIEW_IDENTITY: "1",
  });
  assert.equal(production.productName, "ZCodium");
  assert.equal(production.appId, "dev.zcodium.app");
  assert.equal(preview.appId, "dev.zcodium.app.preview");
  assert.equal(
    resolveWindowsAppUserModelIdForFlavor("production", { isPackaged: false }),
    "dev.zcodium.app.development",
  );
  assert.equal(
    JSON.parse(read("packages/desktop/package.json")).productName,
    production.productName,
  );
  assert.match(read("packages/desktop/src/renderer/index.html"), /<title>ZCodium<\/title>/);
});

test("桌面准备入口在执行子命令前拒绝 Linux，builder 仅配置 dmg / nsis", () => {
  const script = new URL(
    "../../packages/desktop/scripts/prepare-runtime-assets.mjs",
    import.meta.url,
  );
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(script.href)})`],
    {
      encoding: "utf8",
      env: { ...process.env, ZCODE_TARGET_OS: "linux", ZCODE_TARGET_ARCH: "x64" },
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ZCodium desktop only supports Windows and macOS/);
  assert.doesNotMatch(result.stdout, /prepare-runtime-assets:/);
  const builder = read("packages/desktop/electron-builder.config.js");
  assert.match(builder, /target: \["dmg"\]/);
  assert.match(builder, /target: \["nsis"\]/);
  assert.doesNotMatch(builder, /target: \[[^\]]*"(?:zip|AppImage|deb|rpm|pacman)"/);
});

test("设置中的使用统计不挂载 Coding Plan 探测，只读取 v4 本机统计", () => {
  const settings = read("packages/ui/src/SettingsPage.tsx");
  assert.match(settings, /<AppUsagePanel \/>/);
  assert.doesNotMatch(
    settings,
    /useUsageEntitlement|useEnterpriseCodingPlanProducts|CodingPlanUsagePanel/,
  );
  assert.match(
    read("packages/services/src/usage-stats/usageStatsService.ts"),
    /zcodeAgentService\.getAppUsageStats\(/,
  );
});

test("未配置自有 HTTPS 更新源时关闭更新，拒绝官方域与非 origin 值", async () => {
  const { resolveBuildTimeConfig } = await import("../build-time-config.mjs");
  for (const origin of [
    "",
    "http://updates.example.test",
    "https://zcode.z.ai",
    "https://api.z.ai",
    "https://updates.example.test/feed",
    "https://user@updates.example.test",
  ]) {
    const config = await resolveBuildTimeConfig({
      ZCODE_AUTO_UPDATE: "1",
      ZCODIUM_UPDATE_ORIGIN: origin,
    });
    assert.equal(config.autoUpdateEnabled, false, origin);
    assert.equal(config.zcodiumUpdateOrigin, "", origin);
  }
  const config = await resolveBuildTimeConfig({
    ZCODE_AUTO_UPDATE: "1",
    ZCODIUM_UPDATE_ORIGIN: "https://updates.example.test/",
  });
  assert.equal(config.autoUpdateEnabled, true);
  assert.equal(config.zcodiumUpdateOrigin, "https://updates.example.test");
  const main = read("packages/desktop/src/main/index.ts");
  // 守卫对齐 index.ts 的实际门禁写法：官方 4.x 基线用三元表达式按自有源/正式环境决定更新开关，
  // 旧断言期望的 Boolean(ZCODIUM_UPDATE_ORIGIN) 从未存在于实现中。
  assert.match(
    main,
    /ZCODIUM_UPDATE_ORIGIN \? ZCODE_AUTO_UPDATE_ENABLED : ZCODE_ENV === "production"/,
  );
  const updater = read("packages/desktop/src/main/autoUpdater.ts");
  assert.doesNotMatch(updater, /DEFAULT_ZCODE_ENDPOINT_ORIGIN|resolveZcodeJwtToken|deviceMid/);
});

test("启动 HTML、桌面和移动标记使用同一份 ZCodium 图样", () => {
  const bytes = (path) => readFileSync(new URL(`../../${path}`, import.meta.url));
  const icon = bytes("public/logo/icons/512x512.png");
  assert.deepEqual(bytes("packages/desktop/src/renderer/public/logo/icons/512x512.png"), icon);
  assert.deepEqual(bytes("packages/web/public/zcodium-icon.png"), icon);
  assert.deepEqual(bytes("packages/web/public/favicon.ico"), bytes("public/logo/icons/icon.ico"));
  assert.match(
    read("packages/desktop/src/renderer/index.html"),
    /class="startup-logo"[^>]*512x512\.png/,
  );
  assert.match(
    read("packages/web/index.html"),
    /class="zcode-boot-loading__logo"[^>]*zcodium-icon\.png/,
  );
  assert.doesNotMatch(read("packages/ui/src/root/RootStartupLoading.tsx"), /<svg\b/);
  assert.match(read("packages/ui/src/WindowsTopLeftLogo.tsx"), /aria-label="ZCodium"/);
  assert.match(
    read("packages/ui/src/v4/ConversationDraftEmptyState.tsx"),
    /ZCODIUM_WATERMARK_PATH/,
  );
  assert.match(
    read("packages/web/src/web-remote-control/ui/webRemoteControlBrand.tsx"),
    />ZCodium</,
  );
});

test("偏好设置直达本机用量且不接账号与套餐入口", () => {
  const footer = read("packages/ui/src/WorkspaceSidebarFooter.tsx");
  assert.match(footer, /sidebar\.settings\.preferences/);
  assert.match(footer, /TID_SIDEBAR_USAGE_BUTTON/);
  assert.doesNotMatch(footer, /Login|Logout|CodingPlan|Enterprise|Rewards|useOAuth/);
  const sidebar = read("packages/ui/src/project-sidebar/index.tsx");
  assert.match(
    sidebar,
    /const openUsage[^]*?setPendingSettingsUsageIntent\(\);\s*openSettings\(\);/,
  );
  assert.match(sidebar, /onUsageClick=\{openUsage\}/);
  assert.match(
    read("packages/ui/src/SettingsPage.tsx"),
    /onUsageClick=\{handleOpenUsageSettings\}/,
  );
});

test("帮助菜单发起的产品外链只指向 fork", () => {
  const config = JSON.parse(read("config/default.json"));
  assert.equal(config.feedback_url, "https://github.com/No-ni/ZCodium/issues");
  for (const href of Object.values(config.community_urls)) {
    assert.match(href, /^https:\/\/github\.com\/No-ni\/ZCodium(?:\/|$)/);
  }
  const main = read("packages/desktop/src/main/desktopCommandHandlers.ts");
  assert.match(
    main,
    /async function openChangelog\(\) \{\s*await shell\.openExternal\("https:\/\/github\.com\/No-ni\/ZCodium\/releases"\)/,
  );
  assert.match(main, /async function openFeedback\(\)[^]*?readLocalAppConfig\(\)/);
});

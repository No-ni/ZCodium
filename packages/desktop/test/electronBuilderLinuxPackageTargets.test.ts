import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function readBuilderConfig(os: string, env = "production") {
  vi.stubEnv("ZCODE_TARGET_OS", os);
  vi.stubEnv("ZCODE_TARGET_ARCH", "x64");
  vi.stubEnv("ZCODE_ENV", env);
  return (await import("../electron-builder.config.js")).default;
}

// 不把上游 Linux 安装包或 macOS ZIP 目标带回 ZCodium；这里仅加载配置，不执行打包。
describe("ZCodium 桌面打包目标", () => {
  it.each(["win32", "darwin"])("%s 仅声明 NSIS 与 DMG 安装包目标", async (platform) => {
    const config = await readBuilderConfig(platform);
    expect(config.win?.target).toEqual(["nsis"]);
    expect(config.mac?.target).toEqual(["dmg"]);
    expect(config.extraResources).not.toContainEqual(expect.objectContaining({ to: "zcodium-trial-update.yml" }));
    for (const target of ["linux", "appImage", "deb", "rpm", "pacman"]) {
      expect(config).not.toHaveProperty(target);
    }
  });

  it("明确拒绝 Linux 桌面目标，不回退到宿主平台", async () => {
    await expect(readBuilderConfig("linux")).rejects.toThrow(
      "ZCodium desktop only supports Windows and macOS",
    );
  });

  it("免证书试用以独立 Preview 身份打包；macOS 只做 ad-hoc 签名", async () => {
    vi.stubEnv("ZCODE_PREVIEW_IDENTITY", "1");
    vi.stubEnv("ZCODIUM_CERTIFICATE_FREE_TRIAL", "1");
    vi.stubEnv("ZCODIUM_UPDATE_ORIGIN", "");
    const config = await readBuilderConfig("darwin");
    expect(config.appId).toBe("dev.zcodium.app.preview");
    expect(config.productName).toBe("ZCodium Preview");
    expect(config.forceCodeSigning).toBeUndefined();
    expect(config.mac?.identity).toBe("-");
    expect(config.mac?.notarize).toBe(false);
    expect(config.mac?.artifactName).toMatch(/^ZCodium-Trial-/u);
    expect(config.win?.artifactName).toMatch(/^ZCodium-Trial-/u);
    expect(config.extraResources).toContainEqual({
      from: "build/zcodium-trial-update.yml",
      to: "zcodium-trial-update.yml",
    });
    const cacheConfig = await readFile(new URL("../build/zcodium-trial-update.yml", import.meta.url), "utf8");
    expect(parse(cacheConfig)).toEqual({ updaterCacheDirName: "zcodium-trial-updater" });
  });

  it("本地 Preview 配置仍禁用自动推断更新渠道", async () => {
    expect((await readBuilderConfig("win32", "test")).detectUpdateChannel).toBe(false);
  });
});

import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertDesktopMobileRemoteControlBuild,
  createDesktopProductionBuildPlan,
  resolveDesktopBuildCwd,
  resolveDesktopProductionCleanPaths,
} from "../scripts/run-production-build.mjs";

describe("createDesktopProductionBuildPlan", () => {
  it("应通过显式环境变量在各平台统一开启 production 构建", () => {
    const plan = createDesktopProductionBuildPlan({
      cwd: "/repo/packages/desktop",
      baseEnv: { PATH: "/usr/bin" },
    });

    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({
      label: "desktop production bundles",
      parallel: [
        {
          command: "pnpm",
          args: ["exec", "tsup"],
          env: {
            PATH: "/usr/bin",
            NODE_ENV: "production",
          },
        },
        {
          command: "pnpm",
          args: ["exec", "vite", "build"],
          env: {
            PATH: "/usr/bin",
            NODE_ENV: "production",
          },
        },
        {
          command: "pnpm",
          args: ["prepare:mobile-remote-control"],
          env: { NODE_ENV: "production" },
        },
      ],
    });
  });

  it("默认构建 cwd 应落在 desktop 包根目录，而不是 scripts 子目录", () => {
    expect(resolveDesktopBuildCwd()).toMatch(/packages[\\/]desktop$/);
  });

  it("生产构建前应清理会进入 app.asar 的旧 out 产物但保留 metadata", () => {
    expect(resolveDesktopProductionCleanPaths("/repo/packages/desktop")).toEqual(
      [
        "/repo/packages/desktop/out/main",
        "/repo/packages/desktop/out/host",
        "/repo/packages/desktop/out/preinstalled-tools",
        "/repo/packages/desktop/out/preload",
        "/repo/packages/desktop/out/renderer",
        "/repo/packages/desktop/out/mobile-remote-control",
        "/repo/packages/desktop/out/plugin-sandbox",
        "/repo/packages/desktop/out/extension-host",
        "/repo/packages/desktop/out/.main-build-ready",
        "/repo/packages/desktop/out/.host-build-ready",
        "/repo/packages/desktop/out/.preload-build-ready",
        "/repo/packages/desktop/out/.extension-host-build-ready",
      ].map((entry) => resolve(entry)),
    );
  });
});

describe("LAN mobile build artifact gate", () => {
  const desktop = resolve("/fixture/desktop");
  const html =
    '<script type="module" crossorigin src="/assets/mobile.js"></script><link rel="modulepreload" href="/assets/bridge.js"><link rel="stylesheet" href="/assets/mobile.css">';
  const readable = new Set(
    ["assets/mobile.js", "assets/bridge.js", "assets/mobile.css"].map((entry) =>
      resolve(desktop, "out/mobile-remote-control", entry),
    ),
  );
  const fs = {
    loadIndex: async () => html,
    assetExists: async (file: string) => readable.has(file),
  };
  it("接受不依赖外站、资源齐备的手机入口", async () => {
    await expect(assertDesktopMobileRemoteControlBuild(desktop, fs)).resolves.toBeUndefined();
  });
  it("拒绝旧的空壳输出、漏打的预加载脚本或错误部署 base", async () => {
    for (const fixture of [
      {
        ...fs,
        loadIndex: async () => {
          throw new Error("missing");
        },
      },
      { ...fs, loadIndex: async () => "<title>Empty</title>" },
      {
        ...fs,
        loadIndex: async () => html.replace("/assets/mobile.js", "/remote/v4/assets/mobile.js"),
      },
      {
        ...fs,
        assetExists: async (file: string) =>
          file !== resolve(desktop, "out/mobile-remote-control/assets/bridge.js"),
      },
    ]) {
      await expect(assertDesktopMobileRemoteControlBuild(desktop, fixture)).rejects.toThrow(
        "LAN mobile frontend",
      );
    }
  });
});

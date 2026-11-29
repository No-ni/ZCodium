import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { test } from "node:test";
import { createBuildTimeConfigDefines, isCertificateFreeTrialBuild, resolveBuildTimeConfig } from "../build-time-config.mjs";

const root = resolve(import.meta.dirname, "../..");
const testBase = process.env.ZCODIUM_VALIDATION_DIR;

async function fixture(t, data) {
  // 由验证调用方保证该路径不是重解析点；没有显式隔离目录就不写盘。
  if (!testBase) {
    t.skip("设置工作树内的 ZCODIUM_VALIDATION_DIR 后运行");
    return null;
  }
  const target = resolve(testBase);
  assert.ok(target.toLowerCase().startsWith(`${root.toLowerCase()}${sep}`));
  const { realpath } = await import("node:fs/promises");
  assert.equal((await realpath(target)).toLowerCase(), target.toLowerCase());
  const dir = await mkdtemp(resolve(target, "build-time-config-"));
  const defaultsPath = resolve(dir, "defaults.json");
  if (data !== undefined) await writeFile(defaultsPath, data);
  return defaultsPath;
}

test("默认拒绝上报和更新", async (t) => {
  const defaultsPath = await fixture(t);
  if (!defaultsPath) return;
  assert.deepEqual(await resolveBuildTimeConfig({}, { defaultsPath }), {
    zcodiumUpdateOrigin: "",
    certificateFreeTrial: false,
    armsRumEndpoint: "",
    telemetryReportEndpoint: "",
    autoUpdateEnabled: false,
  });
});

test("私有默认配置和构建端点都不能恢复官方上报；自有更新源只从构建环境读取", async (t) => {
  const defaultsPath = await fixture(
    t,
    JSON.stringify({
      ZCODE_ARMS_RUM_ENDPOINT: "https://rum.example.test",
      ZCODE_TELEMETRY_REPORT_ENDPOINT: "https://report.example.test",
      ZCODIUM_UPDATE_ORIGIN: "https://private.example.test",
      ZCODE_AUTO_UPDATE: "1",
    }),
  );
  if (!defaultsPath) return;
  const env = {
    ZCODE_ARMS_RUM_ENDPOINT: "https://override.example.test",
    ZCODE_TELEMETRY_REPORT_ENDPOINT: "https://override.example.test",
  };
  assert.deepEqual(await resolveBuildTimeConfig(env, { defaultsPath }), {
    zcodiumUpdateOrigin: "",
    certificateFreeTrial: false,
    armsRumEndpoint: "",
    telemetryReportEndpoint: "",
    autoUpdateEnabled: false,
  });
  assert.deepEqual(
    await resolveBuildTimeConfig(
      { ...env, ZCODIUM_UPDATE_ORIGIN: "https://update.example.test" },
      { defaultsPath },
    ),
    {
      zcodiumUpdateOrigin: "https://update.example.test",
      certificateFreeTrial: false,
      armsRumEndpoint: "",
      telemetryReportEndpoint: "",
      autoUpdateEnabled: true,
    },
  );
  assert.equal(
    (
      await resolveBuildTimeConfig(
        { ZCODE_AUTO_UPDATE: "0", ZCODIUM_UPDATE_ORIGIN: "https://update.example.test" },
        { defaultsPath },
      )
    ).autoUpdateEnabled,
    false,
  );
});

test("不接受错误格式的私有默认配置", async (t) => {
  const defaultsPath = await fixture(t, "[1]");
  if (!defaultsPath) return;
  await assert.rejects(resolveBuildTimeConfig({}, { defaultsPath }), /必须是 JSON 对象/);
});

test("define 以 JSON 字面量注入", () => {
  assert.deepEqual(
    createBuildTimeConfigDefines({
      zcodiumUpdateOrigin: "https://update.example.test",
      certificateFreeTrial: false,
      armsRumEndpoint: "",
      telemetryReportEndpoint: "",
      autoUpdateEnabled: true,
    }),
    {
      __ZCODIUM_UPDATE_ORIGIN__: '"https://update.example.test"',
      __ZCODIUM_CERTIFICATE_FREE_TRIAL__: "false",
      __ZCODE_ARMS_RUM_ENDPOINT__: '""',
      __ZCODE_TELEMETRY_REPORT_ENDPOINT__: '""',
      __ZCODE_AUTO_UPDATE_ENABLED__: "true",
    },
  );
});

test("免证书模式只能由生产环境的 Preview 构建显式声明且不能混入签名或其他源", () => {
  const trial = { ZCODE_ENV: "production", ZCODE_PREVIEW_IDENTITY: "1", ZCODIUM_CERTIFICATE_FREE_TRIAL: "1" };
  assert.equal(isCertificateFreeTrialBuild(trial), true);
  assert.equal(isCertificateFreeTrialBuild({ ...trial, ZCODIUM_CERTIFICATE_FREE_TRIAL: "0" }), false);
  for (const bad of [
    { ZCODE_PREVIEW_IDENTITY: "0" },
    { ZCODE_ENV: "test" },
    { ZCODIUM_UPDATE_ORIGIN: "https://updates.example.test" },
    { ZCODIUM_REQUIRE_RELEASE_SIGNING: "1" },
    { ZCODE_ENABLE_MAC_SIGN: "1" },
    { WIN_CSC_LINK: "mock" },
  ]) assert.throws(() => isCertificateFreeTrialBuild({ ...trial, ...bad }), /invalid-certificate-free-trial/u);
  assert.equal(createBuildTimeConfigDefines({ certificateFreeTrial: true }).__ZCODIUM_CERTIFICATE_FREE_TRIAL__, "true");
});

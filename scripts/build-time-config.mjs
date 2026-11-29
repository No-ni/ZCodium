import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * 桌面构建期可选能力：只允许显式自有更新源；原有上报 defines 恒为关闭状态。
 * ZCODE_AUTO_UPDATE 的开关保留环境变量优先级，自有更新源不读私有默认配置。
 * 规则见 docs/specs/zcodium/product-boundaries.md。
 */
export const PRIVATE_BUILD_DEFAULTS_PATH = resolve(
  import.meta.dirname,
  "../config/private/build-defaults.json",
);

const ENABLED_VALUES = new Set(["1", "true", "yes"]);

async function readPrivateDefaults(path) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`构建期私有默认配置必须是 JSON 对象：${path}`);
    }
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

function pickValue(env, defaults, key) {
  // 环境变量显式设置（包括空字符串）时优先，空字符串表示关闭该项能力
  if (typeof env[key] === "string") return env[key].trim();
  const value = defaults[key];
  return typeof value === "string" ? value.trim() : "";
}

function parseZCodiumUpdateOrigin(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return "";
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    if (
      ["z.ai", "bigmodel.cn", "zhipuai.cn"].some(
        (host) => hostname === host || hostname.endsWith(`.${host}`),
      )
    )
      return "";
    return url.origin;
  } catch {
    return "";
  }
}

export function isCertificateFreeTrialBuild(env = process.env) {
  if (env.ZCODIUM_CERTIFICATE_FREE_TRIAL !== "1") return false;
  if (
    env.ZCODE_ENV?.trim().toLowerCase() !== "production" ||
    env.ZCODE_PREVIEW_IDENTITY?.trim() !== "1" ||
    env.ZCODIUM_UPDATE_ORIGIN?.trim() ||
    ["ZCODIUM_REQUIRE_RELEASE_SIGNING", "ZCODE_ENABLE_MAC_SIGN", "ZCODE_ENABLE_WINDOWS_SIGN"]
      .some((key) => env[key] === "1") ||
    ["WIN_CSC_LINK", "CSC_LINK"].some((key) => env[key]?.trim())
  ) {
    throw new Error("invalid-certificate-free-trial-build-context");
  }
  return true;
}

export async function resolveBuildTimeConfig(
  env = process.env,
  { defaultsPath = PRIVATE_BUILD_DEFAULTS_PATH } = {},
) {
  const defaults = await readPrivateDefaults(defaultsPath);
  // 更新发布授权只来自显式构建配置，不从官方业务环境或私有默认值继承。
  const zcodiumUpdateOrigin = parseZCodiumUpdateOrigin(env.ZCODIUM_UPDATE_ORIGIN?.trim());
  return {
    zcodiumUpdateOrigin,
    certificateFreeTrial: isCertificateFreeTrialBuild(env),
    // 官方上报不是本 fork 的可配置能力；不接受私有默认配置或 CI 环境注入。
    armsRumEndpoint: "",
    telemetryReportEndpoint: "",
    autoUpdateEnabled:
      Boolean(zcodiumUpdateOrigin) &&
      ENABLED_VALUES.has(pickValue(env, defaults, "ZCODE_AUTO_UPDATE").toLowerCase()),
  };
}

export function createBuildTimeConfigDefines(config) {
  return {
    __ZCODE_ARMS_RUM_ENDPOINT__: JSON.stringify(config.armsRumEndpoint),
    __ZCODE_TELEMETRY_REPORT_ENDPOINT__: JSON.stringify(config.telemetryReportEndpoint),
    __ZCODIUM_UPDATE_ORIGIN__: JSON.stringify(config.zcodiumUpdateOrigin),
    __ZCODIUM_CERTIFICATE_FREE_TRIAL__: JSON.stringify(config.certificateFreeTrial === true),
    __ZCODE_AUTO_UPDATE_ENABLED__: JSON.stringify(config.autoUpdateEnabled),
  };
}

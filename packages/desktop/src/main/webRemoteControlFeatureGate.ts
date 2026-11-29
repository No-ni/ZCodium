import { createHash } from "node:crypto";
import type { WebRemoteControlRelayConfigurationIssue } from "@zcode/shared";

const RELAY_ORIGIN = "ZCODIUM_RELAY_ORIGIN";
const RELAY_DEVICE_KEY = "ZCODIUM_RELAY_DEVICE_KEY";
type DesktopEnv = Record<string, string | undefined>;

export type SelfHostedRelayStartupConfig =
  | { kind: "unavailable"; issue: WebRemoteControlRelayConfigurationIssue }
  | {
      kind: "ready";
      remoteUrl: string;
      relayWsUrl: string;
      login: { userId: string; jwt: string };
    };

function declaresRelay(env: DesktopEnv): boolean {
  return env[RELAY_ORIGIN] !== undefined || env[RELAY_DEVICE_KEY] !== undefined;
}

export function mergeDesktopEnvLayer(
  target: Record<string, string>,
  layer: Record<string, string>,
): void {
  // 地址和密钥要成对来自同一层，否则覆盖地址可能把另一个中继的凭据发给新地址。
  if (declaresRelay(layer)) {
    delete target[RELAY_ORIGIN];
    delete target[RELAY_DEVICE_KEY];
  }
  Object.assign(target, layer);
}

/** 在组装子进程环境前捕获，成功或失败都不把密钥留在环境中。 */
export function takeSelfHostedRelayStartupConfig(
  launchEnv: DesktopEnv,
  developmentEnv: DesktopEnv,
  isOfficialHostname: (hostname: string) => boolean,
): SelfHostedRelayStartupConfig {
  const source = declaresRelay(launchEnv) ? launchEnv : developmentEnv;
  const rawOrigin = source[RELAY_ORIGIN]?.trim();
  const key = source[RELAY_DEVICE_KEY]?.trim();
  delete launchEnv[RELAY_DEVICE_KEY];
  delete developmentEnv[RELAY_DEVICE_KEY];

  return validateSelfHostedRelayConfig(rawOrigin, key, isOfficialHostname, true);
}

export function selectSelfHostedRelayConfig(
  startup: SelfHostedRelayStartupConfig,
  manual: { origin?: string; deviceKey?: string },
  isOfficialHostname: (hostname: string) => boolean,
): SelfHostedRelayStartupConfig {
  // 留空才能使用启动配置；用户填写一项时绝不把另一来源的密钥和地址拼在一起。
  if (!manual.origin?.trim() && !manual.deviceKey?.trim()) return startup;
  return validateSelfHostedRelayConfig(manual.origin, manual.deviceKey, isOfficialHostname);
}

export function validateSelfHostedRelayConfig(
  origin: string | undefined,
  deviceKey: string | undefined,
  isOfficialHostname: (hostname: string) => boolean,
  allowLoopbackHttp = false,
): SelfHostedRelayStartupConfig {
  const rawOrigin = origin?.trim();
  const key = deviceKey?.trim();
  if (!rawOrigin && !key) return { kind: "unavailable", issue: "missing-config" };
  if (!rawOrigin) return { kind: "unavailable", issue: "missing-origin" };
  if (!key) return { kind: "unavailable", issue: "missing-device-key" };
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(key)) {
    return { kind: "unavailable", issue: "invalid-device-key" };
  }

  try {
    const url = new URL(rawOrigin);
    const secure =
      url.protocol === "https:" ||
      (allowLoopbackHttp && url.protocol === "http:" && url.hostname === "127.0.0.1");
    if (
      !secure ||
      isOfficialHostname(url.hostname) ||
      (rawOrigin !== url.origin && rawOrigin !== url.origin + "/")
    ) {
      return { kind: "unavailable", issue: "invalid-origin" };
    }
    return {
      kind: "ready",
      remoteUrl: url.origin + "/remote/v4",
      relayWsUrl: url.origin.replace(/^http/, "ws") + "/api/v1/remote/ws2",
      login: { userId: createHash("sha256").update(key).digest("hex"), jwt: key },
    };
  } catch {
    return { kind: "unavailable", issue: "invalid-origin" };
  }
}

export interface WebRemoteControlFeatureGate {
  isEnabled(): boolean;
  assertEnabled(): void;
}

export function createWebRemoteControlFeatureGate(enabled = true): WebRemoteControlFeatureGate {
  return {
    isEnabled: () => enabled,
    assertEnabled: () => {
      if (!enabled) {
        throw new Error("Web remote control is disabled in this build");
      }
    },
  };
}

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  mergeDesktopEnvLayer,
  selectSelfHostedRelayConfig,
  takeSelfHostedRelayStartupConfig,
} from "../../packages/desktop/src/main/webRemoteControlFeatureGate.ts";

const origin = "https://relay.example.test";
const key = randomBytes(32).toString("base64url");
const isOfficial = (hostname: string) => hostname === "official.example.test";
const configure = (url = origin, secret = key): Record<string, string> => ({
  ZCODIUM_RELAY_ORIGIN: url,
  ZCODIUM_RELAY_DEVICE_KEY: secret,
});

test("桌面远控以启动环境为准并在装配时移除两处密钥", () => {
  const launch = configure(origin + "/");
  const local = configure("https://dev-relay.example.test");
  const result = takeSelfHostedRelayStartupConfig(launch, local, isOfficial);
  assert.equal(result.kind, "ready");
  if (result.kind !== "ready") return;
  assert.equal(result.remoteUrl, origin + "/remote/v4");
  assert.equal(result.relayWsUrl, "wss://relay.example.test/api/v1/remote/ws2");
  assert.ok(result.login.jwt === key);
  assert.equal(result.login.userId.length, 64);
  assert.equal(Object.hasOwn(launch, "ZCODIUM_RELAY_DEVICE_KEY"), false);
  assert.equal(Object.hasOwn(local, "ZCODIUM_RELAY_DEVICE_KEY"), false);
});

test("开发配置可用，但部分启动配置不能配上开发密钥", () => {
  const good = takeSelfHostedRelayStartupConfig({}, configure(), isOfficial);
  assert.equal(good.kind, "ready");
  const local = configure();
  const incomplete = takeSelfHostedRelayStartupConfig(
    { ZCODIUM_RELAY_ORIGIN: origin },
    local,
    isOfficial,
  );
  assert.deepEqual(incomplete, { kind: "unavailable", issue: "missing-device-key" });
  assert.equal(Object.hasOwn(local, "ZCODIUM_RELAY_DEVICE_KEY"), false);
});

test("开发 dotenv 不跨文件拼接中继地址和设备密钥，不丢其他设置", () => {
  const merged = { ...configure(), OTHER_SETTING: "old" };
  mergeDesktopEnvLayer(merged, {
    ZCODIUM_RELAY_ORIGIN: "https://second.example.test",
    OTHER_SETTING: "new",
  });
  assert.equal(merged.OTHER_SETTING, "new");
  assert.deepEqual(takeSelfHostedRelayStartupConfig({}, merged, isOfficial), {
    kind: "unavailable",
    issue: "missing-device-key",
  });
});

test("缺项和格式问题只返回安全分类，不暴露地址或密钥", () => {
  assert.deepEqual(takeSelfHostedRelayStartupConfig({}, {}, isOfficial), {
    kind: "unavailable",
    issue: "missing-config",
  });
  assert.deepEqual(
    takeSelfHostedRelayStartupConfig({ ZCODIUM_RELAY_DEVICE_KEY: key }, {}, isOfficial),
    {
      kind: "unavailable",
      issue: "missing-origin",
    },
  );
  const malformedKey = configure(origin, "invalid!");
  assert.deepEqual(takeSelfHostedRelayStartupConfig(malformedKey, {}, isOfficial), {
    kind: "unavailable",
    issue: "invalid-device-key",
  });
  assert.equal(Object.hasOwn(malformedKey, "ZCODIUM_RELAY_DEVICE_KEY"), false);
  for (const value of [
    "not an origin",
    "https://official.example.test",
    "https://relay.example.test/page",
    "https://user@relay.example.test",
    "https://relay.example.test/?x=1",
    "http://relay.example.test",
  ]) {
    assert.deepEqual(takeSelfHostedRelayStartupConfig(configure(value), {}, isOfficial), {
      kind: "unavailable",
      issue: "invalid-origin",
    });
  }
  assert.equal(
    takeSelfHostedRelayStartupConfig(configure("http://127.0.0.1:8765"), {}, isOfficial).kind,
    "ready",
  );
});

test("桌面表单仅在两项都空时回退启动配置，完整输入可无重启覆盖", () => {
  const startup = takeSelfHostedRelayStartupConfig(configure(), {}, isOfficial);
  const missing = takeSelfHostedRelayStartupConfig({}, {}, isOfficial);
  const otherOrigin = "https://manual.example.test";
  const otherKey = randomBytes(32).toString("base64url");
  assert.equal(selectSelfHostedRelayConfig(startup, { origin: "  " }, isOfficial), startup);
  assert.deepEqual(selectSelfHostedRelayConfig(missing, {}, isOfficial), {
    kind: "unavailable",
    issue: "missing-config",
  });
  assert.deepEqual(selectSelfHostedRelayConfig(startup, { origin: otherOrigin }, isOfficial), {
    kind: "unavailable",
    issue: "missing-device-key",
  });
  assert.deepEqual(selectSelfHostedRelayConfig(startup, { deviceKey: otherKey }, isOfficial), {
    kind: "unavailable",
    issue: "missing-origin",
  });
  const manual = selectSelfHostedRelayConfig(
    startup,
    { origin: otherOrigin, deviceKey: otherKey },
    isOfficial,
  );
  assert.equal(manual.kind, "ready");
  if (manual.kind !== "ready") throw new Error("manual relay was not ready");
  assert.equal(manual.remoteUrl, otherOrigin + "/remote/v4");
  assert.ok(manual.login.jwt === otherKey);
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Desktop does not install or initialize the upstream ARMS SDK", async () => {
  const load = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
  const [root, desktop, lock, main, host] = await Promise.all([
    load("package.json"),
    load("packages/desktop/package.json"),
    load("pnpm-lock.yaml"),
    load("packages/desktop/src/main/index.ts"),
    load("packages/desktop/src/host/index.ts"),
  ]);
  for (const source of [root, desktop, lock]) assert.doesNotMatch(source, /@arms\/rum-/);
  assert.doesNotMatch(
    main,
    /appARMSBootstrap|startNotifications\(\)|registerDesktopStabilityMonitors\(/,
  );
  assert.doesNotMatch(
    host,
    /registerHostNetworkTelemetry\(|registerHostServiceResourceTelemetry\(|startHostSelfResourceTelemetry\(/,
  );
});

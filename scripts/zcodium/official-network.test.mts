import assert from "node:assert/strict";
import test from "node:test";
import { createNodeApiClient } from "../../packages/services/src/providers/api/nodeApiClient.ts";

test("Host 业务 API 在传输前拦截官方端点与其设置重写，私有 API 不跟随重定向", async () => {
  const called = [];
  const api = createNodeApiClient({
    resolveZCodeEndpointOrigin: () => "https://legacy-override.example.test",
    fetchImpl: async (url, init) => {
      called.push({ url: String(url), redirect: init?.redirect });
      return new Response("{}", { headers: { "content-type": "application/json" } });
    },
  });
  for (const url of [
    "https://zcode.z.ai/api/v1/client/configs",
    "https://legacy-override.example.test/api/v1/shares",
    "https://CHAT.Z.AI./oauth/token",
    "https://bigmodel.cn/api/monitor/usage/quota/limit",
  ]) {
    await assert.rejects(api.request(url), /Official cloud services are disabled/);
  }
  assert.deepEqual(called, []);
  await api.request("https://user-provider.example.test/v1/models");
  assert.deepEqual(called, [
    { url: "https://user-provider.example.test/v1/models", redirect: "error" },
  ]);
});

import { readZCodiumOtlpExportEnv } from "../../packages/shared/src/runtimeEnv.ts";
import { createCliOAuthClient } from "../../apps/zcode-cli/packages/adapters/src/auth/cli-oauth.ts";

test("OTLP requires explicit opt-in and exactly the configured non-official origin", () => {
  const endpoint = "https://collector.example.test/v1/traces";
  const selected = {
    ZCODIUM_ENABLE_OTLP_EXPORT: "1",
    ZCODIUM_OTLP_ORIGIN: "https://collector.example.test",
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint,
  };
  assert.deepEqual(readZCodiumOtlpExportEnv({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint }), {});
  assert.deepEqual(
    readZCodiumOtlpExportEnv({
      ...selected,
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.other.test/v1/metrics",
    }),
    {},
  );
  assert.deepEqual(
    readZCodiumOtlpExportEnv({ ...selected, ZCODIUM_OTLP_ORIGIN: "https://zcode.z.ai" }),
    {},
  );
  assert.deepEqual(
    readZCodiumOtlpExportEnv({ ...selected, ZCODE_TELEMETRY_USER_ID: "synthetic" }),
    selected,
  );
});

test("standalone CLI cannot start an official login or poll its endpoint", async () => {
  const client = createCliOAuthClient({
    providerId: "zai",
    httpClient: { request: async () => assert.fail("no outbound request") },
  });
  await assert.rejects(client.init({ pollToken: "synthetic" }), /login is disabled/);
  await assert.rejects(
    client.poll({ pollToken: "synthetic", flowId: "synthetic" }),
    /login is disabled/,
  );
});

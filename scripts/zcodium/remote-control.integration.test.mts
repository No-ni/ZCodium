import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createRequire, registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import test, { type TestContext } from "node:test";
import {
  createWebRemoteControlFeatureGate,
  validateSelfHostedRelayConfig,
} from "../../packages/desktop/src/main/webRemoteControlFeatureGate.ts";
import { startSelfHostedRelay } from "./self-hosted-relay.mts";
import { createAcknowledgedWebRemoteControlRelayProtocol } from "../../packages/client/src/webRemoteControlAcknowledgedRelayProtocol.ts";
import { VSBuffer } from "../../packages/rpc/src/buffer.ts";

// 只替换没有被调用的 Electron 原生入口；Manager、HTTP、WS 和 MessagePort 都走实际实现。
const electronStub =
  "data:text/javascript," +
  encodeURIComponent(
    'export const BrowserWindow = new Proxy({}, { get() { throw Error("unexpected Electron call"); } }); export const ipcMain = BrowserWindow; export const app = { isPackaged: false, getPath: () => process.cwd() };',
  );
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === "electron"
      ? { url: electronStub, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});
const { createWebRemoteControlManager } =
  await import("../../packages/desktop/src/main/webRemoteControlManager.ts");
const { WebRemoteControlDeviceTransport } =
  await import("../../packages/desktop/src/main/web-remote-relay/webRemoteControlTransport.ts");
hook.deregister();

const require = createRequire(new URL("../../packages/desktop/package.json", import.meta.url));
const { WebSocket } =
  require("ws") as typeof import("../../packages/desktop/node_modules/@types/ws/index.d.mts");
type Options = Parameters<typeof createWebRemoteControlManager>[0];
type ResolveEndpoint = NonNullable<Options["resolveZCodiumEndpoint"]>;
type Endpoint = Extract<Awaited<ReturnType<ResolveEndpoint>>, { kind: "ready" }>;
const context = { workspacePath: "/fixture/project" };
const targets = [
  { ...context, kind: "local" as const, label: "Local" },
  {
    ...context,
    workspaceIdentity: "ssh:fixture:/fixture/project",
    remoteSessionId: "ssh-session",
    kind: "remote" as const,
    label: "SSH",
  },
];
const windowId = 21;

function harness(
  t: TestContext,
  resolveZCodiumEndpoint: ResolveEndpoint,
  options: Partial<Options> = {},
) {
  const attachments: Array<{
    id: string;
    windowId: number;
    target: Parameters<Options["attachWorkspaceHost"]>[1];
  }> = [];
  const released: string[] = [];
  const ports = new Map<string, MessageChannel>();
  const disabled = () => assert.fail("unexpected official endpoint, persistence or platform call");
  const manager = createWebRemoteControlManager({
    selfHosted: true,
    resolveZCodiumEndpoint,
    relayWsUrl: "",
    mobileRemoteControlUrl: "",
    deviceMid: "fixture-mid",
    deviceName: "fixture-device",
    appVersion: "4.0.0",
    featureGate: createWebRemoteControlFeatureGate(),
    getLogin: async () => disabled(),
    deviceStorage: {
      load: async () => disabled(),
      save: async () => disabled(),
      clearLegacy: async () => disabled(),
    },
    startupRestoreStorageProvider: {
      load: async () => disabled(),
      save: async () => disabled(),
      clear: async () => {},
    },
    logger: { info() {}, warn() {}, error() {} },
    platformHandlers: {} as Options["platformHandlers"],
    reconnectWorkspace: async () => disabled(),
    attachWorkspaceHost: async (id, target) => {
      const attachmentId = "attachment-" + (attachments.length + 1);
      const channel = new MessageChannel();
      ports.set(attachmentId, channel);
      attachments.push({ id: attachmentId, windowId: id, target });
      return {
        attachmentId,
        entryId: "fixture-existing-host",
        port: {
          on: channel.port1.addEventListener.bind(channel.port1),
          off: channel.port1.removeEventListener.bind(channel.port1),
          start: channel.port1.start.bind(channel.port1),
          close: channel.port1.close.bind(channel.port1),
          postMessage: channel.port1.postMessage.bind(channel.port1),
        } as unknown as Awaited<ReturnType<Options["attachWorkspaceHost"]>>["port"],
        process: {} as Awaited<ReturnType<Options["attachWorkspaceHost"]>>["process"],
      };
    },
    setTerminalOwner() {},
    releaseWorkspaceHostAttachment(id) {
      released.push(id);
      ports.get(id)?.port1.close();
      ports.get(id)?.port2.close();
      ports.delete(id);
    },
    disposeWorkspaceHostAttachmentsForWindow() {},
    disposeWorkspaceHostAttachmentsForRemoteSession() {},
    ...options,
  });
  manager.syncAvailableWorkspaces(windowId, targets);
  t.after(async () => {
    await manager.disposeWindow(windowId);
    await manager.disposeWindow(windowId + 1);
    manager.disposeNotifications();
    for (const channel of ports.values()) {
      channel.port1.close();
      channel.port2.close();
    }
  });
  return { manager, attachments, released, ports };
}

async function waitFor(check: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(check(), "condition did not become true");
}

async function endpoint(t: TestContext, mode: "lan" | "relay", knownKey?: string) {
  const deviceKey = knownKey ?? randomBytes(32).toString("base64url");
  const listener = await startSelfHostedRelay({
    deviceKey,
    port: 0,
    ...(mode === "lan"
      ? {
          lan: {
            address: "127.0.0.1",
            acceptsPeer: (address) => address === "127.0.0.1",
            serve: async (_request, response) => {
              response.writeHead(200).end("mobile fixture");
            },
          },
        }
      : { origin: "http://127.0.0.1" }),
  });
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= listener.close());
  t.after(close);
  // 外部模式仍走真实 HTTP/WS；测试 Origin 不带端口，借 fetcher 将请求送往 loopback，避免部署 TLS 或访问公网。
  const origin = mode === "lan" ? listener.origin : "http://127.0.0.1";
  const transportOrigin = `http://127.0.0.1:${listener.port}`;
  const endpoint: Endpoint = {
    kind: "ready",
    remoteUrl: origin + "/remote/v4",
    relayWsUrl: transportOrigin.replace("http", "ws") + "/api/v1/remote/ws2",
    login: { userId: "fixture-user", jwt: deviceKey },
    fetcher: (url, options) => fetch(new URL(url.pathname, transportOrigin), options),
    ...(mode === "lan" ? { close } : {}),
  };
  return { endpoint, close, origin, transportOrigin, deviceKey };
}

type RelayFixture = Awaited<ReturnType<typeof endpoint>>;
async function post(site: RelayFixture, path: string, data: object, session?: string) {
  return fetch(site.transportOrigin + "/api/v1/remote/" + path, {
    method: "POST",
    body: JSON.stringify(data),
    headers: {
      Origin: site.origin,
      "Content-Type": "application/json",
      ...(session ? { Authorization: "Bearer " + session } : {}),
    },
  });
}
async function exchange(site: RelayFixture, qr: string) {
  const url = new URL(qr);
  const sid = url.searchParams.get("sid")!;
  const grant = new URLSearchParams(url.hash.slice(1)).get("pair")!;
  const response = await post(site, "zcodium/exchange", { sid, grant });
  assert.equal(response.status, 200);
  const result = (await response.json()) as { data: { session: string } };
  return { session: result.data.session, sid };
}
async function terminal(
  t: TestContext,
  site: RelayFixture,
  pairing: Awaited<ReturnType<typeof exchange>>,
) {
  const response = await post(site, "token", { role: "terminal" }, pairing.session);
  assert.equal(response.status, 200);
  const { data } = (await response.json()) as { data: { token: string } };
  const uri = new URL(site.endpoint.relayWsUrl);
  uri.searchParams.set("token", data.token);
  const ws = new WebSocket(uri, { origin: site.origin });
  ws.on("error", () => {});
  t.after(() => ws.terminate());
  await once(ws, "open");
  const ack = once(ws, "message");
  ws.send(JSON.stringify({ type: "auth_init", device_sid: pairing.sid }));
  const [raw] = await ack;
  assert.equal(JSON.parse(raw.toString()).pair_status, "matched");
  return ws;
}

async function appRequest(
  socket: InstanceType<typeof WebSocket>,
  payload: Record<string, unknown>,
  reply: string,
) {
  const abort = AbortSignal.timeout(3000);
  // 过滤 unsolicited task view、workspace list 和心跳；用请求 ID 等待对应响应。
  const response = new Promise<Record<string, any>>((resolve, reject) => {
    const message = (raw: Buffer) => {
      const wire = JSON.parse(raw.toString());
      if (
        wire.type !== "data" ||
        wire.payload.zcode_type !== reply ||
        wire.payload.requestId !== payload.requestId
      )
        return;
      socket.off("message", message);
      abort.removeEventListener("abort", timedOut);
      resolve(wire.payload);
    };
    const timedOut = () => {
      socket.off("message", message);
      reject(new Error("Missing reply: " + reply));
    };
    abort.addEventListener("abort", timedOut, { once: true });
    socket.on("message", message);
  });
  socket.send(JSON.stringify({ type: "data", payload }));
  return response;
}

for (const mode of ["lan", "relay"] as const)
  test(
    `${mode}: Main pairs, isolates workspace identities, keeps a bridge on same-page reconnect and releases on switch`,
    { timeout: 12_000 },
    async (t) => {
      const site = await endpoint(t, mode);
      let starts = 0;
      const { manager, attachments, released, ports } = harness(t, async (connection) => {
        assert.equal(connection.mode, mode);
        starts++;
        return site.endpoint;
      });
      assert.equal(await manager.restorePreviouslyEnabled(windowId, targets), false);
      assert.equal(starts, 0);
      assert.equal(manager.getStatus(windowId).status, "idle");
      const start = await manager.startAuthorized(
        windowId,
        context,
        manager.authorizeStart(windowId, context),
        mode === "relay" ? { mode } : undefined,
      );
      assert.equal(start.connectionMode, mode);
      assert.ok(!JSON.stringify(start).includes(site.deviceKey));
      const pairing = await exchange(site, start.qrUrl);
      let mobile = await terminal(t, site, pairing);
      const owner = "fixture-mobile-page";
      const bootstrap = await appRequest(
        mobile,
        { zcode_type: "bootstrap-request", requestId: "boot", terminalClientSessionId: owner },
        "bootstrap-response",
      );
      assert.equal(bootstrap.success, true);
      assert.deepEqual(
        bootstrap.result.workspaces
          .map((workspace: { workspaceIdentity?: string }) => workspace.workspaceIdentity ?? null)
          .sort(),
        [null, targets[1]!.workspaceIdentity].sort(),
      );
      const open = (workspaceKey: string, generation: number, requestId: string) =>
        appRequest(
          mobile,
          {
            zcode_type: "workspace-bridge-open",
            requestId,
            workspaceKey,
            bridgeSessionId: "fixture-bridge-" + generation,
            bridgeGeneration: generation,
            terminalClientSessionId: owner,
          },
          "workspace-bridge-ready",
        );
      await open(context.workspacePath, 1, "local-first");
      assert.equal(attachments[0]?.target.kind, "local");
      // 丢弃首次 ACK，断线恢复后重发同序号，实际 MessagePort 只收到一份而非重复投递。
      const hostPort = ports.get("attachment-1")!.port2;
      const accepted: string[] = [];
      const firstAck = Promise.withResolvers<void>();
      const replayedAck = Promise.withResolvers<void>();
      let dropAck = true;
      hostPort.on("message", (raw: Uint8Array) => accepted.push(Buffer.from(raw).toString()));
      const bridge = createAcknowledgedWebRemoteControlRelayProtocol({
        bridgeSessionId: "fixture-bridge-1",
        bridgeGeneration: 1,
        sendFrame(payload) {
          if (mobile.readyState !== WebSocket.OPEN) return false;
          mobile.send(JSON.stringify({ type: "data", payload }));
          return true;
        },
      });
      t.after(() => bridge.dispose());
      const onMobileWire = (raw: Buffer) => {
        const { type, payload } = JSON.parse(raw.toString());
        if (type !== "data") return;
        if (payload.zcode_type === "rpc-frame-ack") {
          if (dropAck) {
            firstAck.resolve();
            return;
          }
          replayedAck.resolve();
        }
        bridge.acceptPayload(payload);
      };
      mobile.on("message", onMobileWire);
      const fromPhone = once(hostPort, "message", { signal: AbortSignal.timeout(3000) });
      bridge.protocol.send(VSBuffer.fromString("fixture-input"));
      await Promise.all([fromPhone, firstAck.promise]);
      assert.deepEqual(accepted, ["fixture-input"]);
      const closed = once(mobile, "close");
      mobile.close();
      await closed;
      mobile = await terminal(t, site, pairing);
      await appRequest(
        mobile,
        {
          zcode_type: "bootstrap-request",
          requestId: "boot-again",
          terminalClientSessionId: owner,
        },
        "bootstrap-response",
      );
      await open(context.workspacePath, 1, "local-retry");
      assert.equal(attachments.length, 1);
      dropAck = false;
      mobile.on("message", onMobileWire);
      bridge.replayUnacknowledged();
      await replayedAck.promise;
      const fromHost = Promise.withResolvers<string>();
      const received = bridge.protocol.onMessage((value) => fromHost.resolve(value.toString()));
      hostPort.postMessage(Uint8Array.from(Buffer.from("fixture-host-response")));
      assert.equal(await fromHost.promise, "fixture-host-response");
      received.dispose();
      assert.deepEqual(accepted, ["fixture-input"]);
      const remote = await open(targets[1]!.workspaceIdentity!, 2, "remote-first");
      assert.equal(attachments[1]?.target.remoteSessionId, "ssh-session");
      assert.equal(attachments[1]?.target.workspaceIdentity, targets[1]!.workspaceIdentity);
      assert.equal(attachments[1]?.windowId, windowId);
      assert.deepEqual(released, ["attachment-1"]);
      assert.equal(remote.bridgeGeneration, 2);
      assert.equal(manager.getStatus(windowId + 1).status, "idle");
      await manager.disposeWindow(windowId);
      assert.deepEqual(released, ["attachment-1", "attachment-2"]);
      if (mode === "relay")
        assert.equal(
          (await post(site, "token", { role: "terminal" }, pairing.session)).status,
          401,
        );
      else await assert.rejects(fetch(site.transportOrigin + "/remote/v4"));
    },
  );

test(
  "LAN reissues a usable pairing grant after the paired terminal disconnects",
  { timeout: 15_000 },
  async (t) => {
    const site = await endpoint(t, "lan");
    const { manager } = harness(t, async () => site.endpoint);
    const start = await manager.startAuthorized(
      windowId,
      context,
      manager.authorizeStart(windowId, context),
    );
    const firstQr = start.qrUrl;
    assert.ok(firstQr);
    const firstPairing = await exchange(site, firstQr);
    const mobile = await terminal(t, site, firstPairing);
    await waitFor(() => manager.getStatus(windowId).mobileConnected === true);
    // exchange 成功即消费授权；旧码不能再次使用。
    const consumedGrant = new URLSearchParams(new URL(firstQr).hash.slice(1)).get("pair");
    assert.equal(
      (await post(site, "zcodium/exchange", { sid: firstPairing.sid, grant: consumedGrant }))
        .status,
      401,
    );
    mobile.close();
    // 宽限确认断开后重新签发，并回到等待态。
    await waitFor(() => {
      const status = manager.getStatus(windowId);
      return (
        status.status === "running" &&
        !status.mobileConnected &&
        !!status.qrUrl &&
        status.qrUrl !== firstQr
      );
    }, 10_000);
    const nextQr = manager.getStatus(windowId).qrUrl;
    assert.ok(nextQr);
    const nextPairing = await exchange(site, nextQr);
    await terminal(t, site, nextPairing);
    await waitFor(() => manager.getStatus(windowId).mobileConnected === true);
  },
);

test(
  "Main does not start a replacement before an overlapping previous stop completes",
  { timeout: 10_000 },
  async (t) => {
    const first = await endpoint(t, "lan");
    const closeEntered = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    first.endpoint.close = async () => {
      closeEntered.resolve();
      await releaseClose.promise;
      await first.close();
    };
    const calls: string[] = [];
    const { manager } = harness(t, async (choice) => {
      if (choice.mode === "lan") return first.endpoint;
      calls.push(choice.origin ?? "");
      return { kind: "unavailable", issue: "missing-device-key" };
    });
    await manager.start(windowId, context);
    const older = manager
      .start(windowId, context, { mode: "relay", origin: "https://older.invalid" })
      .catch(() => {});
    await closeEntered.promise;
    const newest = manager
      .start(windowId, context, { mode: "relay", origin: "https://newer.invalid" })
      .catch(() => {});
    try {
      await setImmediate();
      assert.deepEqual(calls, []);
    } finally {
      releaseClose.resolve();
      await Promise.all([older, newest]);
    }
    assert.deepEqual(calls, ["https://newer.invalid"]);
    assert.equal(manager.getStatus(windowId).relayConfigurationIssue, "missing-device-key");
  },
);

test(
  "a terminal transport failure closes LAN and removes its QR while retaining an error",
  { timeout: 10_000 },
  async (t) => {
    const site = await endpoint(t, "lan");
    let fail: ((error: Error) => void) | undefined;
    const { manager } = harness(t, async () => site.endpoint, {
      createDeviceTransport(options) {
        fail = options.onError;
        return new WebRemoteControlDeviceTransport(options);
      },
    });
    await manager.start(windowId, context);
    fail?.(new Error("fixture-terminal-failure"));
    const failed = manager.getStatus(windowId);
    assert.equal(failed.status, "error");
    assert.ok(!failed.qrUrl && !failed.connectUrl);
    await assert.rejects(fetch(site.transportOrigin + "/remote/v4"));
  },
);

test("invalid manual relay inputs do not use the LAN or report official login", async (t) => {
  const { manager } = harness(t, async (choice) => {
    assert.equal(choice.mode, "relay");
    if (choice.mode === "relay")
      return validateSelfHostedRelayConfig(
        choice.origin,
        choice.deviceKey,
        (host) => host === "official.invalid",
      );
    throw new Error("unexpected mode");
  });
  const key = randomBytes(32).toString("base64url");
  for (const [origin, deviceKey, issue] of [
    ["https://relay.invalid", undefined, "missing-device-key"],
    ["http://relay.invalid", key, "invalid-origin"],
    ["https://official.invalid", key, "invalid-origin"],
  ]) {
    await assert.rejects(
      manager.start(windowId, context, { mode: "relay", origin, deviceKey }),
      /relay-configuration-required/,
    );
    const status = manager.getStatus(windowId);
    assert.equal(status.relayConfigurationIssue, issue);
    assert.equal(status.connectionMode, "relay");
    assert.ok(!JSON.stringify(status).includes(key));
  }
});

test(
  "stop during LAN preparation waits for a late listener and leaves other windows active",
  { timeout: 10_000 },
  async (t) => {
    const first = await endpoint(t, "lan");
    const other = await endpoint(t, "relay");
    const preparing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { manager } = harness(t, async (choice) => {
      if (choice.mode === "relay") return other.endpoint;
      preparing.resolve();
      await resume.promise;
      return first.endpoint;
    });
    const cancelled = assert.rejects(manager.start(windowId, context));
    await preparing.promise;
    let stopped = false;
    const stopping = manager.stop(windowId).then(() => {
      stopped = true;
    });
    try {
      const independent = await manager.start(windowId + 1, context, { mode: "relay" });
      assert.equal(independent.connectionMode, "relay");
      assert.equal(stopped, false);
    } finally {
      resume.resolve();
      await Promise.all([stopping, cancelled]);
    }
    await assert.rejects(fetch(first.transportOrigin + "/remote/v4"));
    assert.equal(manager.getStatus(windowId).status, "idle");
    assert.equal(manager.getStatus(windowId + 1).status, "running");
  },
);

test(
  "switch LAN → relay, reject wrong key without fallback, then switch back and revoke relay",
  { timeout: 10_000 },
  async (t) => {
    const first = await endpoint(t, "lan");
    const third = await endpoint(t, "lan");
    const external = await endpoint(t, "relay");
    const badKey = randomBytes(32).toString("base64url");
    let lanStarts = 0;
    const { manager } = harness(t, async (choice) =>
      choice.mode === "lan"
        ? ++lanStarts === 1
          ? first.endpoint
          : third.endpoint
        : {
            ...external.endpoint,
            login: { ...external.endpoint.login, jwt: choice.deviceKey ?? external.deviceKey },
          },
    );
    const lan = await manager.start(windowId, context);
    const lanSession = await exchange(first, lan.qrUrl);
    const mobile = await terminal(t, first, lanSession);
    const mobileClosed = once(mobile, "close");
    await assert.rejects(
      manager.start(windowId, context, { mode: "relay", deviceKey: badKey }),
      /auth-required/,
    );
    await mobileClosed;
    await assert.rejects(fetch(first.transportOrigin + "/remote/v4"));
    const failed = manager.getStatus(windowId);
    assert.equal(failed.status, "error");
    assert.equal(failed.connectionMode, "relay");
    assert.ok(!failed.qrUrl && !JSON.stringify(failed).includes(badKey));
    assert.equal(lanStarts, 1);
    const remote = await manager.start(windowId, context, {
      mode: "relay",
      deviceKey: external.deviceKey,
    });
    const remoteSession = await exchange(external, remote.qrUrl);
    await manager.start(windowId, context);
    assert.equal(manager.getStatus(windowId).connectionMode, "lan");
    assert.equal(
      (await post(external, "token", { role: "terminal" }, remoteSession.session)).status,
      401,
    );
  },
);

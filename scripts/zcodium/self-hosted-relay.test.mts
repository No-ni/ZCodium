import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createLanMobileAssetHandler,
  selectLanInterface,
} from "../../packages/desktop/src/main/web-remote-relay/zcodiumLanRemoteControl.ts";
import { startSelfHostedRelay } from "./self-hosted-relay.mts";

const require = createRequire(new URL("../../packages/server/package.json", import.meta.url));
const { WebSocket } = require("ws");
for (const mode of ["HTTPS relay", "LAN"] as const)
  test(
    `${mode}: one-time pairing, SID scope, replayable reconnect and revocation`,
    { timeout: 10_000 },
    async (t) => {
      const deviceKey = randomBytes(32).toString("base64url");
      let clock = Date.now();
      const localAddress = "127.0.0.1";
      const webRoot = fileURLToPath(new URL("../../packages/web", import.meta.url));
      const relay = await startSelfHostedRelay({
        ...(mode === "LAN"
          ? {
              lan: {
                address: localAddress,
                acceptsPeer: (peer) => peer === localAddress,
                serve: await createLanMobileAssetHandler(webRoot),
              },
            }
          : { origin: "https://relay.invalid" }),
        deviceKey,
        port: 0,
        now: () => clock,
      });
      const { origin } = relay;
      t.after(() => relay.close());
      const http = `http://127.0.0.1:${relay.port}/api/v1/remote`;
      async function post(
        path: string,
        body: object,
        options: { bearer?: string; origin?: string } = {},
      ) {
        const response = await fetch(`${http}${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(options.bearer ? { Authorization: `Bearer ${options.bearer}` } : {}),
            ...(options.origin ? { Origin: options.origin } : {}),
          },
          body: JSON.stringify(body),
          redirect: "error",
        });
        return { status: response.status, body: await response.json() };
      }
      if (mode === "LAN") {
        const page = await fetch(origin + "/remote/v4?ignored=1");
        assert.equal(page.status, 200);
        assert.ok(page.headers.get("content-security-policy")?.includes("'sha256-"));
        assert.equal(page.headers.get("cache-control"), "no-store");
        assert.match(await page.text(), /<title>ZCodium<\/title>/);
        assert.equal((await fetch(origin + "/")).status, 404);
        assert.equal((await fetch(origin + "/index.html")).status, 404);
        assert.equal((await fetch(origin + "/secret.js.map")).status, 404);
        assert.equal((await fetch(origin + "/%2e%2e%2fpackage.json")).status, 404);
        assert.equal(
          (await fetch(origin + "/remote/v4", { headers: { origin: "https://other.invalid" } }))
            .status,
          403,
        );
        // fetch 会重写 Host；用原生 HTTP 保留模拟请求头，验证绑定地址之外的 Host 被拒绝。
        const { get } = await import("node:http");
        assert.equal(
          await new Promise((resolve, reject) => {
            get(origin + "/remote/v4", { headers: { Host: "other.invalid" } }, (response) => {
              response.resume();
              resolve(response.statusCode);
            }).on("error", reject);
          }),
          403,
        );
      }
      const device = { bearer: deviceKey };
      assert.equal((await post("/device", { device_mid: "d" })).status, 401);
      assert.equal((await post("/token", { role: "terminal" }, device)).status, 401);
      const sid = (await post("/device", { device_mid: "d" }, device)).body.data.device_sid;
      const otherSid = (await post("/device", { device_mid: "other" }, device)).body.data
        .device_sid;
      async function open(role: "device" | "terminal", auth = device, target = sid) {
        const ticket = await post("/token", { role }, auth);
        assert.equal(ticket.status, 200);
        const url = `ws://127.0.0.1:${relay.port}/api/v1/remote/ws2?token=${ticket.body.data.token}&mid=synthetic`;
        const ws = new WebSocket(url, role === "terminal" ? { origin } : {});
        ws.on("error", () => {});
        await once(ws, "open");
        const result = readFrame(ws);
        ws.send(JSON.stringify({ type: "auth_init", device_sid: target }));
        return { ws, result: await result, url };
      }
      const readFrame = async (ws: InstanceType<typeof WebSocket>) => {
        const [message] = await once(ws, "message");
        return JSON.parse(message.toString());
      };
      const desktop = await open("device");
      assert.equal(desktop.result.pair_status, "waiting");
      assert.equal(
        (await post("/zcodium/grant", { device_sid: sid }, { bearer: deviceKey, origin })).status,
        401,
      );
      const expire = (await post("/zcodium/grant", { device_sid: sid }, device)).body.data.grant;
      clock += 121_000;
      assert.equal(
        (await post("/zcodium/exchange", { sid, grant: expire }, { origin })).status,
        401,
      );
      const grant = (await post("/zcodium/grant", { device_sid: sid }, device)).body.data.grant;
      assert.equal(
        (await post("/zcodium/exchange", { sid, grant }, { origin: "https://other.invalid" }))
          .status,
        403,
      );
      assert.equal(
        (await post("/zcodium/exchange", { sid: otherSid, grant }, { origin })).status,
        401,
      );
      const exchanged = await post("/zcodium/exchange", { sid, grant }, { origin });
      assert.equal(exchanged.status, 200);
      assert.equal((await post("/zcodium/exchange", { sid, grant }, { origin })).status, 401);
      const auth = { origin, bearer: exchanged.body.data.session };
      const crossSid = await open("terminal", auth, otherSid);
      assert.equal(crossSid.result.code, "DEVICE_OFFLINE");
      const paired = readFrame(desktop.ws);
      const mobile = await open("terminal", auth);
      assert.equal(mobile.result.pair_status, "matched");
      assert.equal((await paired).pair_status, "matched");
      const replay = new WebSocket(mobile.url, { origin });
      await assert.rejects(once(replay, "open"), /401/);
      const received = readFrame(mobile.ws);
      desktop.ws.send(JSON.stringify({ type: "data", payload: { generation: 1, sequence: 42 } }));
      assert.deepEqual((await received).payload, { generation: 1, sequence: 42 });
      const waiting = readFrame(desktop.ws);
      mobile.ws.close();
      assert.equal((await waiting).pair_status, "waiting");
      const resumed = await open("terminal", auth);
      assert.equal(resumed.result.pair_status, "matched");
      // 不等心跳：已过期的页面即使还持有 OPEN socket，也不能再收到桌面数据。
      const afterExpiry = Promise.race([
        once(resumed.ws, "message").then(() => "data"),
        once(resumed.ws, "close").then(() => "closed"),
      ]);
      clock += 2 * 60 * 60_000;
      desktop.ws.send(JSON.stringify({ type: "data", payload: { generation: 1, sequence: 43 } }));
      assert.equal(await afterExpiry, "closed");
      assert.equal((await post("/token", { role: "terminal" }, auth)).status, 401);
      assert.equal((await post("/device/delete", { device_sid: sid }, device)).status, 200);
      assert.equal((await post("/token", { role: "terminal" }, auth)).status, 401);
    },
  );

test("relay refuses official and insecure non-loopback origins", async () => {
  const deviceKey = randomBytes(32).toString("base64url");
  for (const origin of ["https://zcode.z.ai", "https://sub.zai.org.", "http://relay.invalid"]) {
    await assert.rejects(startSelfHostedRelay({ origin, deviceKey, port: 0 }), /configuration/);
  }
});

test("LAN chooses a private IPv4 network over virtual, public or loopback adapters", () => {
  const nic = (address: string, internal = false) => ({
    address,
    internal,
    netmask: "255.255.255.0",
    family: "IPv4" as const,
    cidr: address + "/24",
    mac: "00:00:00:00:00:00",
  });
  assert.equal(
    selectLanInterface({ Loopback: [nic("127.0.0.1", true)], Public: [nic("203.0.113.1")] }),
    undefined,
  );
  assert.equal(
    selectLanInterface({ "vEthernet (WSL)": [nic("172.20.0.2")], WiFi: [nic("192.168.10.2")] })
      ?.name,
    "WiFi",
  );
});

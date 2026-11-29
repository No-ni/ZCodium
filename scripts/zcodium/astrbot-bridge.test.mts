import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";
import { startBotsBridgeServer } from "../../packages/desktop/src/host/astrbot/bridgeServer.ts";
import { createAstrBotBotProvider } from "../../packages/services/src/bots/astrbot/astrbotProvider.ts";
import type { BotsBridgeCommandFrame } from "../../packages/shared/src/bots/contract.ts";

const require = createRequire(new URL("../../packages/desktop/package.json", import.meta.url));
const { WebSocket } = require("ws");
const command: BotsBridgeCommandFrame = {
  v: 2,
  kind: "command",
  id: "frame-a",
  commandId: "event-a",
  actor: { channel: "synthetic", externalUserId: "synthetic:user-a", chatType: "private" },
  command: { type: "prompt", text: "synthetic request" },
};

test("AstrBot provider cannot be driven by RPC-shaped JSON", () => {
  const provider = createAstrBotBotProvider();
  assert.deepEqual(provider.parseCallback({ ...command, zcodeBotId: "bot" }), []);
  const trusted = provider.createTrustedCallback(command, "bot");
  assert.equal(provider.parseCallback(trusted)[0]?.botId, "bot");
  assert.deepEqual(provider.parseCallback(trusted), []);
});

test(
  "loopback authenticates before hello, gates disabled bot, and refuses command replay after reconnect",
  { timeout: 10_000 },
  async (t) => {
    let calls = 0;
    let resumeCalls = 0;
    let enabled = false;
    const token = randomBytes(32).toString("base64url");
    const bridge = await startBotsBridgeServer({
      token,
      port: 0,
      getStatus: async () => ({ enabled, workspaceCount: enabled ? 1 : 0 }),
      handleCommand: async (frame) => {
        calls++;
        bridge.transport.send({
          v: 2,
          kind: "accepted",
          id: "accept",
          inReplyTo: frame.id,
          streamId: "stream",
        });
        return true;
      },
      resume: async () => {
        resumeCalls++;
      },
      ack: () => {},
    });
    t.after(() => bridge.close());
    const url = `ws://127.0.0.1:${bridge.port}/bots/bridge/v2`;
    await assert.rejects(once(new WebSocket(url), "open"), /401/);
    const read = async (ws: InstanceType<typeof WebSocket>) => {
      const [data] = await once(ws, "message");
      return JSON.parse(data.toString());
    };
    async function connect() {
      const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
      await once(ws, "open");
      const frame = read(ws);
      ws.send(
        JSON.stringify({
          v: 2,
          kind: "hello",
          id: "hello",
          clientId: "plugin",
          channels: ["synthetic"],
        }),
      );
      assert.equal((await frame).kind, "welcome");
      return ws;
    }
    const ws = await connect();
    let response = read(ws);
    ws.send(JSON.stringify(command));
    assert.equal((await response).code, "BRIDGE_DISABLED");
    assert.equal(calls, 0);
    enabled = true;
    response = read(ws);
    ws.send(JSON.stringify(command));
    assert.equal((await response).kind, "accepted");
    assert.equal(calls, 1);
    const closed = once(ws, "close");
    ws.close();
    await closed;
    const reconnected = await connect();
    response = read(reconnected);
    reconnected.send(JSON.stringify({ ...command, id: "frame-b" }));
    assert.equal((await response).code, "DUPLICATE_COMMAND");
    assert.equal(calls, 1);
    assert.equal(resumeCalls, 1);
  },
);

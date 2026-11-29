import type { AstrBotBridgeListenerOptions } from "./contract.js";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  BOTS_BRIDGE_PATH,
  BOTS_BRIDGE_PROTOCOL_VERSION as v,
  safeParseBotsBridgeClientFrame,
  type BotsBridgeClientFrame,
  type BotsBridgeServerFrame,
} from "@zcode/shared";
import { WebSocket, WebSocketServer } from "ws";

export function isAstrBotBridgeToken(value: string | undefined): value is string {
  return !!value && /^[A-Za-z0-9_-]{43,128}$/.test(value);
}

/** Transport-only: authenticated plugin, bounded admission and reconnect; all Bot state stays in Host. */
export async function startBotsBridgeServer(options: AstrBotBridgeListenerOptions) {
  if (!isAstrBotBridgeToken(options.token)) throw new Error("Invalid AstrBot bridge token");
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const tokenDigest = digest(options.token);
  const server = createServer(
    { requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 8192 },
    (_req, res) => {
      res.writeHead(404).end();
    },
  );
  server.maxConnections = 8;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
  });
  const admitted = new Set<string>();
  const targets = new Set<string>();
  let admitting = false;
  let owner: WebSocket | undefined;
  const send = (ws: WebSocket, frame: BotsBridgeServerFrame) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 512 * 1024) return ws.terminate();
    ws.send(JSON.stringify(frame));
  };
  server.on("upgrade", (req, socket, head) => {
    const provided = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43,128})$/)?.[1];
    if (
      req.url !== BOTS_BRIDGE_PATH ||
      req.headers.origin ||
      !provided ||
      !timingSafeEqual(digest(provided), tokenDigest)
    ) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    if (wss.clients.size >= 2) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      let hello = false;
      let frameAt = Date.now();
      let count = 0;
      let alive = true;
      const helloDeadline = setTimeout(() => {
        if (owner !== ws) ws.terminate();
      }, 5000);
      const heartbeat = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, 20_000);
      ws.on("pong", () => {
        alive = true;
      });
      ws.on("error", () => ws.terminate());
      ws.on("close", () => {
        clearTimeout(helloDeadline);
        clearInterval(heartbeat);
        if (owner === ws) owner = undefined;
      });
      const error = (inReplyTo: string, code: string) =>
        send(ws, {
          v,
          kind: "error",
          id: randomUUID(),
          inReplyTo,
          code,
          message:
            code === "BRIDGE_FAILED"
              ? "Bridge command outcome is unknown."
              : "Bridge did not submit the command.",
        });
      async function handle(frame: BotsBridgeClientFrame) {
        if (frame.kind === "hello") {
          if (hello || frame.channels.length > 32 || (frame.resume?.length ?? 0) > 64)
            return ws.terminate();
          hello = true;
          const status = await options.getStatus();
          if (ws.readyState !== WebSocket.OPEN) return;
          owner?.terminate();
          owner = ws;
          send(ws, { v, kind: "welcome", id: randomUUID(), inReplyTo: frame.id, ...status });
          if (status.enabled)
            await options.resume(frame.resume ?? [], (delivery) => {
              if (owner === ws) send(ws, delivery);
            });
          return;
        }
        if (owner !== ws) return ws.terminate();
        if (frame.kind === "ack" && frame.ok) options.ack(frame.inReplyTo);
        if (frame.kind !== "command") return;
        const target = JSON.stringify([
          frame.actor.chatType,
          frame.actor.chatId ?? frame.actor.externalUserId,
        ]);
        if (admitted.has(frame.commandId)) return error(frame.id, "DUPLICATE_COMMAND");
        if (admitted.size >= 4096 || (targets.size >= 64 && !targets.has(target)))
          return error(frame.id, "BRIDGE_CAPACITY");
        if (admitting) return error(frame.id, "BRIDGE_BUSY");
        admitting = true;
        try {
          if (
            !(await options.getStatus()).enabled ||
            owner !== ws ||
            ws.readyState !== WebSocket.OPEN
          )
            return error(frame.id, "BRIDGE_DISABLED");
          // 入站登记先于业务调用；插件断线重连只能补投下行，不能重交已受理命令。
          admitted.add(frame.commandId);
          const isNewTarget = !targets.has(target);
          targets.add(target);
          if (!(await options.handleCommand(frame))) {
            // Host 明确未调用业务入口才释放登记；抛错时结果可能未知，不能重复执行。
            admitted.delete(frame.commandId);
            if (isNewTarget) targets.delete(target);
            error(frame.id, "BRIDGE_DISABLED");
          }
        } finally {
          admitting = false;
        }
      }
      ws.on("message", (data, binary) => {
        if (Date.now() - frameAt >= 1000) {
          frameAt = Date.now();
          count = 0;
        }
        if (binary || ++count > 40) return ws.terminate();
        try {
          const parsed = safeParseBotsBridgeClientFrame(JSON.parse(data.toString()));
          if (!parsed.success) return ws.terminate();
          void handle(parsed.data).catch(() => error(parsed.data.id, "BRIDGE_FAILED"));
        } catch {
          ws.terminate();
        }
      });
    });
  });
  server.listen(options.port, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as { port: number }).port,
    transport: {
      send: (frame: BotsBridgeServerFrame) => {
        if (owner) send(owner, frame);
      },
    },
    async close() {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

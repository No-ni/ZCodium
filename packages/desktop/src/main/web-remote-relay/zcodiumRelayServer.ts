import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  parseWebRemoteControlRelayV2HttpRequest,
  parseWebRemoteControlRelayV2OutgoingMessage,
  WEB_REMOTE_CONTROL_RELAY_V2_HTTP as operations,
  WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH,
  type WebRemoteControlRelayV2IncomingMessage,
} from "@zcode/shared/web-remote-relay";

type Socket = WebSocket;
type Role = "device" | "terminal";
type Session = { sid: string; expires: number };
type Ticket = { role: Role; expires: number; session?: string };
type Device = {
  mid: string;
  created: number;
  sockets: Partial<Record<Role, Socket>>;
  grant?: string;
  session?: string;
};
const MAX_FRAME = 1024 * 1024;
const digest = (key: string) => createHash("sha256").update(key).digest();
const key = (bytes = 32) => randomBytes(bytes).toString("base64url");
const secretShape = /^[A-Za-z0-9_-]{43,128}$/;
const grantLifetime = 2 * 60_000;
const sessionLifetime = 2 * 60 * 60_000;

async function readJson(request: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4096) throw new Error("body_limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

type RelayLanBoundary = {
  address: string;
  acceptsPeer(address: string | undefined): boolean;
  serve(request: IncomingMessage, response: ServerResponse, origin: string): Promise<void>;
};

export async function startZCodiumRelayServer(
  options: {
    deviceKey: string;
    port: number;
    now?: () => number;
  } & ({ origin: string; lan?: never } | { origin?: never; lan: RelayLanBoundary }),
) {
  const lan = options.lan;
  const url = options.origin ? new URL(options.origin) : undefined;
  let origin = url?.origin ?? "";
  if (
    !secretShape.test(options.deviceKey) ||
    (!lan &&
      (!url ||
        options.origin !== origin ||
        (url.protocol !== "https:" &&
          !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
        /(^|\.)(z\.ai|zai\.org|bigmodel\.cn|zhipuai\.cn)\.?$/i.test(url.hostname)))
  )
    throw new Error("Invalid self-hosted relay configuration");
  const acceptsRequest = (request: IncomingMessage) =>
    !lan ||
    (request.headers.host === origin.slice("http://".length) &&
      lan.acceptsPeer(request.socket.remoteAddress) &&
      (!request.headers.origin || request.headers.origin === origin));
  const isLocalDevice = (request: IncomingMessage) =>
    !request.headers.origin && (!lan || request.socket.remoteAddress === lan.address);
  const now = options.now ?? Date.now;
  const deviceKey = digest(options.deviceKey);
  const devices = new Map<string, Device>();
  const grants = new Map<string, Session>();
  const sessions = new Map<string, Session>();
  const tickets = new Map<string, Ticket>();
  const webSockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME,
    perMessageDeflate: false,
  });
  let httpBudgetAt = 0;
  let httpBudgetUsed = 0;
  const takeRequest = () => {
    if (now() - httpBudgetAt >= 1000) {
      httpBudgetAt = now();
      httpBudgetUsed = 0;
    }
    return ++httpBudgetUsed <= 80;
  };
  const activeSession = (id: string) => {
    const session = sessions.get(id);
    return session && session.expires > now() && devices.get(session.sid)?.session === id
      ? session
      : undefined;
  };
  const discardDevice = (sid: string, device: Device) => {
    devices.delete(sid);
    if (device.session) sessions.delete(device.session);
    if (device.grant) grants.delete(device.grant);
    for (const ws of Object.values(device.sockets)) ws.terminate();
  };
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5000, maxHeaderSize: 8192 },
    async (request, response) => {
      const reply = (status: number, data?: unknown) => {
        response.writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        });
        response.end(JSON.stringify({ code: status === 200 ? 0 : status, msg: "", data }));
      };
      if (!acceptsRequest(request)) return reply(403);
      if (request.method !== "POST") {
        if (lan && (request.method === "GET" || request.method === "HEAD")) {
          return lan.serve(request, response, origin);
        }
        return reply(404);
      }
      // Vite 的并行模块请求不消耗配对接口的额度，避免手机首屏加载时拿不到配对票据。
      if (!takeRequest()) return reply(429);
      if (request.headers.origin && request.headers.origin !== origin) return reply(403);
      const path = request.url;
      const bearer = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{1,128})$/)?.[1];
      const deviceAuthorized =
        !!bearer && isLocalDevice(request) && timingSafeEqual(digest(bearer), deviceKey);
      const terminalSession =
        request.headers.origin === origin && bearer ? activeSession(bearer) : undefined;
      try {
        if (path === "/api/v1/remote/zcodium/exchange") {
          if (request.headers.origin !== origin) return reply(403);
          const body = (await readJson(request)) as { grant?: unknown; sid?: unknown } | null;
          const grant = typeof body?.grant === "string" ? grants.get(body.grant) : undefined;
          const device = grant && devices.get(grant.sid);
          if (!grant || !device || grant.expires <= now() || grant.sid !== body?.sid)
            return reply(401);
          if (device.sockets.device?.readyState !== WebSocket.OPEN) return reply(503);
          grants.delete(body.grant as string);
          device.grant = undefined;
          if (device.session) sessions.delete(device.session);
          delete device.session;
          device.sockets.terminal?.terminate();
          const session = key();
          sessions.set(session, { sid: grant.sid, expires: now() + sessionLifetime });
          device.session = session;
          return reply(200, { session });
        }
        if (!deviceAuthorized && !(path === operations.token.path && terminalSession))
          return reply(401);
        const body = await readJson(request);
        if (path === operations.register.path && deviceAuthorized) {
          const parsed = parseWebRemoteControlRelayV2HttpRequest("register", body);
          if (!parsed) return reply(400);
          if (devices.size >= 64) return reply(429);
          const sid = `d_${key(16)}`;
          const created = Math.floor(now() / 1000);
          devices.set(sid, { mid: parsed.device_mid, created, sockets: {} });
          return reply(200, {
            device_sid: sid,
            device_mid: parsed.device_mid,
            created_at: created,
            online: false,
            meta: {},
          });
        }
        if (path === operations.delete.path && deviceAuthorized) {
          const parsed = parseWebRemoteControlRelayV2HttpRequest("delete", body);
          if (!parsed) return reply(400);
          const device = devices.get(parsed.device_sid);
          if (device) discardDevice(parsed.device_sid, device);
          return reply(200);
        }
        if (path === operations.token.path) {
          const parsed = parseWebRemoteControlRelayV2HttpRequest("token", body);
          if (!parsed) return reply(400);
          if (parsed.role === "device" ? !deviceAuthorized : !bearer || !activeSession(bearer))
            return reply(401);
          if (tickets.size >= 512) return reply(429);
          const token = key(16);
          tickets.set(token, {
            role: parsed.role,
            expires: now() + 30_000,
            session: parsed.role === "terminal" ? bearer : undefined,
          });
          return reply(200, { token, expires_in: 30 });
        }
        if (path === "/api/v1/remote/zcodium/grant" && deviceAuthorized) {
          const parsed = parseWebRemoteControlRelayV2HttpRequest("delete", body);
          const device = parsed && devices.get(parsed.device_sid);
          if (!parsed || !device || device.sockets.device?.readyState !== WebSocket.OPEN)
            return reply(409);
          if (device.grant) grants.delete(device.grant);
          const grant = key();
          grants.set(grant, { sid: parsed.device_sid, expires: now() + grantLifetime });
          device.grant = grant;
          return reply(200, { grant });
        }
        reply(404);
      } catch {
        if (!response.destroyed) reply(400);
      }
    },
  );
  server.maxConnections = 128;
  function forward(socket: Socket | undefined, message: WebRemoteControlRelayV2IncomingMessage) {
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 2 * MAX_FRAME) return socket.terminate();
    socket.send(JSON.stringify(message));
  }
  function findLivePeer(device: Device, role: Role): Socket | undefined {
    if (role === "terminal") return device.sockets.device;
    const terminal = device.sockets.terminal;
    // 过期可能发生在两个心跳之间，不能向仍 OPEN 但已过期的页面转发下行数据。
    if (terminal && (!device.session || !activeSession(device.session))) {
      terminal.terminate();
      return undefined;
    }
    return terminal;
  }
  server.on("upgrade", (request, socket, head) => {
    if (!acceptsRequest(request) || !takeRequest() || webSockets.clients.size >= 64)
      return socket.destroy();
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      return socket.destroy();
    }
    const token = url.searchParams.get("token");
    const ticket = token ? tickets.get(token) : undefined;
    if (
      url.pathname !== WEB_REMOTE_CONTROL_RELAY_V2_WS_PATH ||
      !token ||
      !ticket ||
      ticket.expires <= now() ||
      (ticket.role === "terminal"
        ? request.headers.origin !== origin || !ticket.session || !activeSession(ticket.session)
        : !isLocalDevice(request))
    ) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    tickets.delete(token);
    webSockets.handleUpgrade(request, socket, head, (ws) => {
      const role = ticket.role;
      const otherRole = role === "device" ? "terminal" : "device";
      const terminalSid = role === "terminal" ? `t_${key(16)}` : "";
      let device: Device | undefined;
      let authedSid: string | undefined;
      let frameAt = now();
      let frames = 0;
      let alive = true;
      const ttl = setTimeout(() => ws.terminate(), 5000);
      const heartbeat = setInterval(() => {
        if (!alive || (ticket.session && !activeSession(ticket.session))) return ws.terminate();
        alive = false;
        ws.ping();
      }, 15_000);
      ws.on("pong", () => {
        alive = true;
      });
      ws.on("error", () => ws.terminate());
      ws.on("message", (raw, binary) => {
        if (now() - frameAt >= 1000) {
          frameAt = now();
          frames = 0;
        }
        if (binary || ++frames > 512) return ws.terminate();
        let parsed;
        try {
          parsed = parseWebRemoteControlRelayV2OutgoingMessage(JSON.parse(raw.toString()));
        } catch {
          return ws.terminate();
        }
        if (!parsed) return ws.terminate();
        if (parsed.type === "auth_init") {
          if (authedSid) return ws.terminate();
          const target = devices.get(parsed.device_sid);
          const permitted =
            !ticket.session || activeSession(ticket.session)?.sid === parsed.device_sid;
          if (!target || !permitted) {
            forward(ws, {
              type: "error",
              code: role === "device" ? "AUTH_FAILED" : "DEVICE_OFFLINE",
            });
            return ws.close();
          }
          clearTimeout(ttl);
          device = target;
          authedSid = parsed.device_sid;
          const old = device.sockets[role];
          device.sockets[role] = ws;
          if (old) {
            forward(old, { type: "error", code: "KICKED" });
            old.close();
          }
          const peer = findLivePeer(device, role);
          const pair_status = peer?.readyState === WebSocket.OPEN ? "matched" : "waiting";
          forward(ws, {
            type: "auth_ack",
            device_sid: authedSid,
            terminal_sid: terminalSid,
            pair_status,
          });
          forward(peer, { type: "pair_status_ack", pair_status });
          return;
        }
        if (
          !device ||
          device.sockets[role] !== ws ||
          (ticket.session && !activeSession(ticket.session))
        )
          return ws.terminate();
        const peer = findLivePeer(device, role);
        if (parsed.type === "pair_status_query") {
          forward(ws, {
            type: "pair_status_ack",
            pair_status: peer?.readyState === WebSocket.OPEN ? "matched" : "waiting",
          });
        } else if (peer?.readyState === WebSocket.OPEN) {
          forward(peer, { type: "data", payload: parsed.payload });
        } else {
          forward(ws, { type: "pair_status_ack", pair_status: "waiting" });
        }
      });
      ws.on("close", () => {
        clearTimeout(ttl);
        clearInterval(heartbeat);
        // 被接管的 socket 晚到的 close 不能释放新 owner。
        if (!device || device.sockets[role] !== ws) return;
        delete device.sockets[role];
        forward(device.sockets[otherRole], { type: "pair_status_ack", pair_status: "waiting" });
      });
    });
  });
  const listening = once(server, "listening");
  server.listen(options.port, lan?.address ?? "127.0.0.1");
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Relay TCP listener unavailable");
  if (lan) origin = `http://${lan.address}:${address.port}`;
  const cleanup = setInterval(() => {
    for (const map of [grants, sessions, tickets]) {
      for (const [id, entry] of map) if (entry.expires <= now()) map.delete(id);
    }
    for (const [sid, device] of devices) {
      if (
        !device.sockets.device &&
        !device.sockets.terminal &&
        now() - device.created * 1000 > sessionLifetime &&
        !(device.session && activeSession(device.session))
      )
        discardDevice(sid, device);
    }
  }, 15_000);
  return {
    origin,
    port: address.port,
    close: async () => {
      clearInterval(cleanup);
      for (const ws of webSockets.clients) ws.terminate();
      webSockets.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

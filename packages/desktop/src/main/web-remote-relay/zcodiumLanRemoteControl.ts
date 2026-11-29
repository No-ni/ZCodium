import { createHash, randomBytes } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { Agent as HttpAgent, type IncomingMessage, type ServerResponse } from "node:http";
import { Agent as FetchAgent, fetch as fetchDirect } from "undici";
import { networkInterfaces } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { WebRemoteControlRelayFetch } from "./contract.js";
import { startZCodiumRelayServer } from "./zcodiumRelayServer.js";

const mimeTypes = new Map([
  ["js", "text/javascript; charset=utf-8"],
  ["mjs", "text/javascript; charset=utf-8"],
  ["css", "text/css; charset=utf-8"],
  ["html", "text/html; charset=utf-8"],
  ["svg", "image/svg+xml"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["ico", "image/x-icon"],
  ["gif", "image/gif"],
  ["mp3", "audio/mpeg"],
  ["webp", "image/webp"],
  ["avif", "image/avif"],
  ["woff2", "font/woff2"],
  ["woff", "font/woff"],
  ["ttf", "font/ttf"],
  ["otf", "font/otf"],
  ["json", "application/json"],
  ["wasm", "application/wasm"],
  ["bcmap", "application/octet-stream"],
  ["pfb", "application/octet-stream"],
]);

function ipNumber(address: string): number {
  return address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0) >>> 0;
}

export function isPrivateLanIpv4(address: string): boolean {
  return /^10\.|^192\.168\.|^172\.(1[6-9]|2[0-9]|3[01])\./.test(address);
}

export function selectLanInterface(interfaces = networkInterfaces()) {
  const candidates = Object.entries(interfaces).flatMap(([name, addresses]) =>
    (addresses ?? [])
      .filter(
        ({ address, cidr, family, internal }) =>
          family === "IPv4" &&
          !internal &&
          isPrivateLanIpv4(address) &&
          Number(cidr?.split("/")[1]) >= 8 &&
          Number(cidr?.split("/")[1]) <= 30,
      )
      .map(({ address, netmask }) => ({ name, address, netmask })),
  );
  // 优先物理接口，避免有线/无线和 WSL、VPN 同时存在时把虚拟网卡写进扫码地址。
  const priority = (name: string) =>
    /virtual|vmware|vethernet|wsl|docker|hyper-v|tunnel|tailscale|vpn|loopback/i.test(name) ? 1 : 0;
  return candidates.sort((a, b) => priority(a.name) - priority(b.name))[0];
}

export async function createLanMobileAssetHandler(directory: string) {
  // 使用 realpath 比较实际落点，开发工作树中的符号链接也不能越过专用产物根。
  const root = await realpath(directory);
  const index = resolve(root, "index.html");
  if ((await realpath(index)) !== index || !(await stat(index)).isFile()) {
    throw new Error("lan-assets-unavailable");
  }
  const html = await readFile(index);
  const scriptHashes = [
    ...html.toString("utf8").matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
  ].flatMap(([, text]) => {
    if (!text) return [];
    const hash = createHash("sha256").update(text.replace(/\r\n?/g, "\n")).digest("base64");
    return ["'sha256-" + hash + "'"];
  });
  return async (request: IncomingMessage, response: ServerResponse, origin: string) => {
    const pathname = request.url?.split("?")[0] ?? "";
    const entry = pathname === "/remote/v4" || pathname === "/remote/v4/";
    const route = entry ? "index.html" : pathname.slice(1);
    const type = mimeTypes.get(route.split(".").at(-1) ?? "");
    const knownAsset =
      /^(assets|pdfjs|material-icons)\//.test(route) ||
      route === "favicon.ico" ||
      route === "zcodium-icon.png";
    // 不托管其他页面、产物 sourcemap 或任意文件；QR 参数对静态路径解析无影响。
    if (
      !type ||
      !pathname.startsWith("/") ||
      (!entry && (!knownAsset || type.startsWith("text/html"))) ||
      !route.split("/").every((part) => /^[A-Za-z0-9_@-][A-Za-z0-9_.@-]*$/.test(part))
    ) {
      response.writeHead(404).end();
      return;
    }
    try {
      const file = await realpath(resolve(root, route));
      const within = relative(root, file);
      if (
        !within ||
        within === ".." ||
        within.startsWith(".." + sep) ||
        isAbsolute(within) ||
        !(await stat(file)).isFile()
      ) {
        response.writeHead(404).end();
        return;
      }
      const body = entry ? html : await readFile(file);
      response
        .writeHead(200, {
          "content-type": type,
          "content-length": body.length,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "content-security-policy": [
            "default-src 'none'",
            ["script-src 'self' 'wasm-unsafe-eval'", ...scriptHashes].join(" "),
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            "media-src 'self' blob:",
            "worker-src 'self' blob:",
            `connect-src 'self' ${origin.replace(/^http:/, "ws:")}`,
            "base-uri 'none'",
            "frame-ancestors 'none'",
            "form-action 'none'",
          ].join("; "),
        })
        .end(request.method === "HEAD" ? undefined : body);
    } catch {
      if (!response.headersSent && !response.destroyed) response.writeHead(404).end();
    }
  };
}

export async function startLanWebRemoteControl(assetsDirectory: string, signal: AbortSignal) {
  const selected = selectLanInterface();
  if (!selected) throw new Error("lan-no-interface");
  const { address, netmask } = selected;
  const mask = ipNumber(netmask);
  const network = ipNumber(address) & mask;
  const serve = await createLanMobileAssetHandler(assetsDirectory).catch(() => {
    throw new Error("lan-assets-unavailable");
  });
  signal.throwIfAborted();
  const deviceKey = randomBytes(32).toString("base64url");
  const relay = await startZCodiumRelayServer({
    deviceKey,
    port: 0,
    lan: {
      address,
      acceptsPeer: (peer) =>
        !!peer && isPrivateLanIpv4(peer) && (ipNumber(peer) & mask) === network,
      serve,
    },
  }).catch(() => {
    throw new Error("lan-listen-unavailable");
  });
  // 本机 device 凭据不能经过启动环境配置的 HTTP 代理；两条链路都显式使用直连 agent。
  const httpAgent = new HttpAgent();
  const fetchAgent = new FetchAgent();
  const fetcher: WebRemoteControlRelayFetch = (input, init) =>
    fetchDirect(input, { ...init, dispatcher: fetchAgent });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      httpAgent.destroy();
      await Promise.all([relay.close(), fetchAgent.destroy()]);
    })());
  if (signal.aborted) {
    await close();
    signal.throwIfAborted();
  }
  return {
    relayWsUrl: relay.origin.replace(/^http:/, "ws:") + "/api/v1/remote/ws2",
    remoteUrl: relay.origin + "/remote/v4",
    login: { jwt: deviceKey, userId: createHash("sha256").update(deviceKey).digest("hex") },
    close,
    fetcher,
    webSocketAgent: httpAgent,
  };
}

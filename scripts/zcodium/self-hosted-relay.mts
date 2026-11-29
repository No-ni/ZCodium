import { pathToFileURL } from "node:url";
import { startZCodiumRelayServer as startSelfHostedRelay } from "../../packages/desktop/src/main/web-remote-relay/zcodiumRelayServer.ts";

export { startSelfHostedRelay };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const port = Number(process.env.ZCODIUM_RELAY_PORT ?? 8765);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid port");
    const relay = await startSelfHostedRelay({
      origin: process.env.ZCODIUM_RELAY_ORIGIN ?? "",
      deviceKey: process.env.ZCODIUM_RELAY_DEVICE_KEY ?? "",
      port,
    });
    console.info("ZCodium relay started on loopback");
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.once(signal, () => {
        void relay.close();
      });
  } catch {
    console.error("ZCodium relay could not start; check configuration and port");
    process.exitCode = 1;
  }
}

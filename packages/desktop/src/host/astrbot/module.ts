export const module = {
  id: "desktop-astrbot-bridge",
  requires: ["shared", "astrbot-wire"],
  provides: ["desktop-astrbot-bridge"],
  publicEntrypoints: ["contract.ts", "bridgeServer.ts"],
} as const;

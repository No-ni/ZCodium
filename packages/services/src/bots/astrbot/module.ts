export const module = {
  id: "astrbot-provider",
  requires: ["shared", "services", "astrbot-wire"],
  provides: ["astrbot-provider"],
  publicEntrypoints: ["contract.ts", "astrbotProvider.ts"],
} as const;

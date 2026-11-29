import { safeParseBotsBridgeClientFrame } from "./contract.js";
export const example = () =>
  safeParseBotsBridgeClientFrame({
    v: 2,
    kind: "hello",
    id: "hello",
    clientId: "plugin",
    channels: [],
  });

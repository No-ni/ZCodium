import type { IAstrBotBridgeService } from "./contract.js";
import type { BotsBridgeCommandFrame } from "@zcode/shared";
export const attachAuthenticatedFrame = (
  port: IAstrBotBridgeService,
  frame: BotsBridgeCommandFrame,
) => port.createTrustedCallback(frame, "example");

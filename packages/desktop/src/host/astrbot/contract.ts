import type { BotsBridgeClientFrame, BotsBridgeServerFrame } from "@zcode/shared";

export type AstrBotBridgeListenerOptions = {
  port: number;
  token: string;
  getStatus(): Promise<{ enabled: boolean; workspaceCount: number }>;
  handleCommand(frame: Extract<BotsBridgeClientFrame, { kind: "command" }>): Promise<boolean>;
  resume(
    cursors: NonNullable<Extract<BotsBridgeClientFrame, { kind: "hello" }>["resume"]>,
    send: (frame: BotsBridgeServerFrame) => void,
  ): Promise<void>;
  ack(deliveryId: string): void;
};

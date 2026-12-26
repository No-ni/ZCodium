import type { ZCodeRuntimeIdleBlocker, ZCodeRuntimePrepareShutdownResult } from "@zcode/shared";

export interface ProcessIdleWindowFacts {
  readBlockers(): ZCodeRuntimeIdleBlocker[];
  onPrepared(idleMs: number): void;
}

export interface ProcessIdleWindow {
  readonly sealed: boolean;
  reset(): void;
  refresh(): void;
  prepare(idleTimeoutMs: number): ZCodeRuntimePrepareShutdownResult;
}

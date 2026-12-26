import { zcodeProtocolMethods, zcodeRuntimePrepareShutdownResultSchema } from "@zcode/shared";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";

export const DEFAULT_LOCAL_RUNTIME_IDLE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_LOCAL_RUNTIME_IDLE_RECHECK_INTERVAL_MS = 60_000;
const DEFAULT_IDLE_PREPARE_TIMEOUT_MS = 5_000;
const METHOD_NOT_FOUND = -32601;

type IdleProbeTiming = { recheckMs: number; requestTimeoutMs: number };
export type RuntimeIdleOutcome = "retired" | "cancelled";
export type RuntimeIdleRetireReason = "idle timeout" | "idle admission sealed";

export function resolveRuntimeIdleProbeTiming(options?: {
  idleRecheckIntervalMs?: number;
  idlePrepareTimeoutMs?: number;
}): IdleProbeTiming {
  return {
    recheckMs:
      options?.idleRecheckIntervalMs && options.idleRecheckIntervalMs > 0
        ? options.idleRecheckIntervalMs
        : DEFAULT_LOCAL_RUNTIME_IDLE_RECHECK_INTERVAL_MS,
    requestTimeoutMs:
      options?.idlePrepareTimeoutMs && options.idlePrepareTimeoutMs > 0
        ? options.idlePrepareTimeoutMs
        : DEFAULT_IDLE_PREPARE_TIMEOUT_MS,
  };
}

/** rejection 来自 unknown；null/undefined/原始值不能直接读 `.code`。诊断只接收 string/number。 */
function readErrorCode(error: unknown): string | number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? code : undefined;
}

/** Host 只按 CLI 的观察结果决定探测节奏；当前 generation 和实际清理仍由调用方持有。 */
export async function runRuntimeIdleProbe(input: {
  client: Pick<ZCodeProtocolClient, "request" | "isAdmissionSealed">;
  timing: IdleProbeTiming;
  idleTimeoutMs: number | undefined;
  target: { workspaceKey: string; pid?: number; runtimeIdentity: string };
  isCurrent(): boolean;
  detach(reason: RuntimeIdleRetireReason): void;
  cleanup(reason: RuntimeIdleRetireReason): Promise<void>;
  markUnsupported(): void;
  settle(outcome: RuntimeIdleOutcome, retryDelayMs: number): void;
  log(message: string, facts: Record<string, unknown>): void;
  warn(message: string, facts: Record<string, unknown>): void;
}): Promise<void> {
  const { client, timing, idleTimeoutMs, target, log, warn } = input;
  let outcome: RuntimeIdleOutcome = "cancelled";
  let retryDelayMs = timing.recheckMs;
  try {
    const result = await client.request(
      zcodeProtocolMethods.runtimePrepareShutdown,
      { idleTimeoutMs: idleTimeoutMs ?? DEFAULT_LOCAL_RUNTIME_IDLE_TIMEOUT_MS },
      zcodeRuntimePrepareShutdownResultSchema,
      {
        // 观察超时不触发 request-timeout 的整进程回收。
        invalidateConnectionOnTimeout: false,
        lifecycle: "observation",
        timeoutMs: timing.requestTimeoutMs,
      },
    );
    if (!result.safe) {
      // 无 blocker 时按 CLI 的剩余窗口重探，不能被 prepare 自己的 drain 重置。
      if (result.blockers.length === 0 && result.retryAfterMs !== undefined) {
        retryDelayMs = Math.max(1, result.retryAfterMs);
      }
      log("ZCode agent process idle preparation pending; keeping process", {
        ...target,
        blockers: result.blockers,
        idleSinceAt: result.idleSinceAt ?? null,
        retryInMs: retryDelayMs,
      });
      return;
    }
    if (!input.isCurrent()) {
      log("ZCode agent process idle preparation superseded; ignoring", target);
      return;
    }
    outcome = "retired";
    log("ZCode agent process idle safety confirmed; reclaiming", { ...target, idleTimeoutMs });
    input.detach("idle timeout");
    try {
      await input.cleanup("idle timeout");
    } catch {
      // 清理失败不恢复已封板的 client；旧树仍由原 owner 持有。
    }
  } catch (error) {
    // 迟到的旧代 rejection 只属于旧 client，不能借它 detach/cleanup/停用当前 owner；
    // 先判代次，finally 仍负责 settle，避免 observation 永久占用主动获取屏障。
    if (!input.isCurrent()) {
      log("ZCode agent process idle preparation superseded; ignoring", target);
      return;
    }
    const code = readErrorCode(error);
    if (client.isAdmissionSealed) {
      // prepare 响应可能丢失，后续明确的封板拒绝仍是同一 client 已封板的证据。
      outcome = "retired";
      input.detach("idle admission sealed");
      try {
        await input.cleanup("idle admission sealed");
      } catch {
        // 下次主动获取连接时仍由原 owner 先核验旧树。
      }
    } else if (code === METHOD_NOT_FOUND) {
      input.markUnsupported();
      log("ZCode agent process idle safety unsupported; keeping process for its lifetime", target);
    } else {
      // 不输出原始 error 对象或 message（可能夹带路径/地址）。
      warn("ZCode agent process idle preparation failed; keeping process", {
        ...target,
        errorName: error instanceof Error ? error.name || "Error" : "UnknownError",
        ...(code !== undefined ? { errorCode: code } : {}),
      });
    }
  } finally {
    input.settle(outcome, retryDelayMs);
  }
}

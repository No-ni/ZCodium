import type { ProcessIdleWindow, ProcessIdleWindowFacts } from "./contract.js";

/** CLI 独占连续空闲窗；同步读取原 owner 的事实，在返回 safe:true 之前封板。 */
export function createProcessIdleWindow(facts: ProcessIdleWindowFacts): ProcessIdleWindow {
  let idleSinceAt: number | undefined;
  let sealed = false;

  return {
    get sealed() {
      return sealed;
    },
    reset() {
      idleSinceAt = undefined;
    },
    refresh() {
      const now = Date.now();
      if (sealed) return;
      let blockers: ReturnType<ProcessIdleWindowFacts["readBlockers"]>;
      try {
        blockers = facts.readBlockers();
      } catch {
        // 保护事实读取失败不能从 refresh 边界逃逸：server request finally 的异常会把
        // 已完成请求判成传输失败，反向请求收口的 timeout/abort 也会因 refresh 先抛
        // 而无法 reject。读不到事实不等于空闲，清空 candidate 保持 fail-closed——
        // 最坏只是延后回收，绝不据此封板。
        idleSinceAt = undefined;
        return;
      }
      if (blockers.length > 0) {
        idleSinceAt = undefined;
        return;
      }
      idleSinceAt ??= now;
    },
    prepare(idleTimeoutMs) {
      if (sealed) {
        return {
          safe: true,
          blockers: [],
          ...(idleSinceAt !== undefined ? { idleSinceAt } : {}),
        };
      }
      const now = Date.now();
      const blockers = facts.readBlockers();
      if (blockers.length > 0) {
        idleSinceAt = undefined;
        return { safe: false, blockers };
      }
      idleSinceAt ??= now;
      const elapsedMs = Math.max(0, now - idleSinceAt);
      if (elapsedMs < idleTimeoutMs) {
        return {
          safe: false,
          blockers: [],
          idleSinceAt,
          retryAfterMs: idleTimeoutMs - elapsedMs,
        };
      }
      // 先封板再输出日志或回包；server 在 dispatch 之前读取同一状态。
      sealed = true;
      facts.onPrepared(elapsedMs);
      return { safe: true, blockers: [], idleSinceAt };
    },
  };
}

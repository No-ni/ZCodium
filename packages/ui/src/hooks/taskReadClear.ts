import type { IServiceAccessor } from "@zcode/services";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { logger } from "@/logger.js";
import { getRemoteWorkspaceSession } from "@/store/remoteWorkspaceSessionStore.js";
import {
  markTaskQueryCacheScopesStale,
  reconcileTaskQueryCacheUnread,
  rollbackTaskQueryCacheUnread,
  setTaskQueryCacheUnreadOverlay,
  useTaskQueryCacheStore,
} from "@/store/taskQueryCacheStore.js";
import { bumpTaskListMembershipVersion } from "@/v4/taskListMembershipVersion.js";

/** 所有已读入口共用的精确 task 坐标；远程 workspace 必须带完整 identity。 */
export interface TaskReadTarget {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

/** 读取 task query row 当前的 unreadAt 快照；无缓存/无 marker 返回 undefined。 */
export function readTaskQueryCacheUnreadAt(targetTask: TaskReadTarget): number | undefined {
  const cachedTaskMeta =
    useTaskQueryCacheStore.getState().taskMetaByEntityKey[buildTaskEntityKey(targetTask)];
  return cachedTaskMeta?.unreadAt;
}

/**
 * 只带 taskId 的入口（系统通知点击）按权威行反查完整坐标。
 * 修复原因：v4 正常桌面路径不填充 legacy `taskListCache`（唯一写入方是 bot 频道，且被
 * `!== null` 门禁挡住），只读它会让后台任务的通知点击连激活都做不到，已读分支更不可达。
 * 任务列表迁到 task query cache 后这里才是真相源，与 quickpick 上下任务的取数口径一致。
 */
export function readTaskQueryCacheTargetByTaskId(
  taskId: string,
): (TaskReadTarget & { unreadAt?: number }) | undefined {
  for (const row of Object.values(useTaskQueryCacheStore.getState().taskMetaByEntityKey)) {
    if (row.taskId !== taskId) continue;
    return {
      taskId,
      workspacePath: row.workspacePath,
      ...(row.workspaceIdentity?.trim() ? { workspaceIdentity: row.workspaceIdentity } : {}),
      ...(typeof row.unreadAt === "number" ? { unreadAt: row.unreadAt } : {}),
    };
  }
  return undefined;
}

/**
 * 从多个已知快照里取最新的 unreadAt marker。
 * 同一 task 的 unreadAt 由 repository 严格递增分配，因此较大值就是更新的一次未读；
 * 点击时用最新 marker 做 CAS，避免拿行快照/query row 的过期值发出无意义的 no-op 命令。
 */
export function resolveNewestKnownUnreadAt(
  ...candidates: Array<number | undefined>
): number | undefined {
  let newest: number | undefined;
  for (const candidate of candidates) {
    if (typeof candidate === "number" && (newest === undefined || candidate > newest)) {
      newest = candidate;
    }
  }
  return newest;
}

/**
 * 已读命令的服务路由，与 useWorkspaceTaskNavigation 的任务选中路径保持同一语义：
 * - 有精确 remoteSessionId 时只认该 attachment 的服务；
 * - 远端但没有可用 session（断连/未注册）返回 null，由调用方回滚并告警；
 * - 只有明确非远端目标才允许使用 base host，禁止把远端未读写回本地。
 */
export function resolveTaskReadServices(options: {
  remoteSessionId?: string | null;
  isRemoteWorkspace: boolean;
  baseServices: IServiceAccessor | null;
}): IServiceAccessor | null {
  if (options.remoteSessionId) {
    return getRemoteWorkspaceSession(options.remoteSessionId)?.services ?? null;
  }
  return options.isRemoteWorkspace ? null : options.baseServices;
}

// 内容区「确认点击」的实时意图通道。它不保存未读状态，只让 useProjectUnreadSignals 的
// 在途完成写入知道本次点击发生在写入期间；写完只清本次回包 marker，不做点击后的任意查询。
type TaskContentReadIntentListener = (targetTask: TaskReadTarget) => void;
const contentReadIntentListeners = new Set<TaskContentReadIntentListener>();

export function subscribeTaskContentReadIntent(
  listener: TaskContentReadIntentListener,
): () => void {
  contentReadIntentListeners.add(listener);
  return () => {
    contentReadIntentListeners.delete(listener);
  };
}

/**
 * 会话内容区确认 click/tap 或用户主动滚动后调用；pointerdown 本身不得调用。
 * 滚动入口只认方向明确的用户滚动或正按住原生滚动条的拖动，程序化滚动不调用。
 */
export function notifyTaskContentReadIntent(targetTask: TaskReadTarget): void {
  for (const listener of contentReadIntentListeners) {
    listener(targetTask);
  }
}

// unreadAt 是严格递增的 CAS marker：同一 task 的同一 marker 只应提交一次清除。
// 通知点击、任务行选中、会话内容点击或连续滚动事件可能在同一 marker 上连续触发，这里统一折叠重复命令；
// 失败时删除记录，让下一次点击可以重试。容量上限避免长会话内记录无限增长。
const SUBMITTED_CLEAR_MARKER_LIMIT = 256;
const submittedClearMarkerByEntityKey = new Map<string, number>();

function rememberSubmittedClear(entityKey: string, marker: number): void {
  submittedClearMarkerByEntityKey.set(entityKey, marker);
  if (submittedClearMarkerByEntityKey.size <= SUBMITTED_CLEAR_MARKER_LIMIT) {
    return;
  }
  const oldestEntityKey = submittedClearMarkerByEntityKey.keys().next().value;
  if (oldestEntityKey !== undefined) {
    submittedClearMarkerByEntityKey.delete(oldestEntityKey);
  }
}

function forgetSubmittedClear(entityKey: string, marker: number): void {
  if (submittedClearMarkerByEntityKey.get(entityKey) === marker) {
    submittedClearMarkerByEntityKey.delete(entityKey);
  }
}

export type TaskReadCommit = (
  expectedUnreadAt: number,
) => Promise<{ unreadAt?: number | null } | null | void>;

/**
 * 所有“打开/点击会话”入口共用的 compare-and-clear 已读合同。
 *
 * 无 marker 直接 no-op（不产生命令）；有 marker 时先对精确 entity key 应用字段级
 * `{ unreadAt: undefined }` overlay，再带 expectedUnreadAt 提交。成功后按服务端返回
 * marker 对账并 bump membership；失败时回滚 overlay、标脏 membership，允许蓝点回来。
 * 同一 marker 重复触发由模块内记录折叠，不会重复发写命令。
 *
 * `commit` 供已有 mutation 路由（项目侧栏 Host controller）复用同一 overlay/CAS/回滚，
 * 而不是各入口各写一份；`services` 与 `commit` 至少提供一个。
 */
export async function markTaskReadWithCompareAndClear(options: {
  targetTask: TaskReadTarget;
  expectedUnreadAt?: number;
  /** 提交前 query cache 值，用于失败回滚；缺省回读缓存。 */
  previousUnreadAt?: number;
  /** null 表示远端未连接：不写入，回滚并告警。 */
  services?: IServiceAccessor | null;
  /** 复用项目侧栏既有 mutation 路由；只提交一次精确 marker，不做点击后的任意 Host 查询。 */
  commit?: TaskReadCommit;
  /** 已经带“时”的日志前缀，例如 "[App] 选择 task 时"。 */
  logLabel: string;
}): Promise<void> {
  const { targetTask, expectedUnreadAt, services, commit, logLabel } = options;
  if (typeof expectedUnreadAt !== "number") {
    return;
  }
  const entityKey = buildTaskEntityKey(targetTask);
  if (submittedClearMarkerByEntityKey.get(entityKey) === expectedUnreadAt) {
    return;
  }
  rememberSubmittedClear(entityKey, expectedUnreadAt);
  const previousUnreadAt = options.previousUnreadAt ?? readTaskQueryCacheUnreadAt(targetTask);
  setTaskQueryCacheUnreadOverlay(targetTask, undefined);
  if (!services && !commit) {
    // 远程 workspace 断开时不能按相同 workspacePath 回退到其他 remote session
    // 或本地 base services，否则会把另一个工作区的未读状态清掉。
    rollbackTaskQueryCacheUnread(targetTask, previousUnreadAt);
    forgetSubmittedClear(entityKey, expectedUnreadAt);
    logger.warn(
      `${logLabel}跳过未读持久化，远程 workspace 未连接 workspace=${targetTask.workspacePath} taskId=${targetTask.taskId}`,
    );
    return;
  }
  try {
    const meta = commit
      ? await commit(expectedUnreadAt)
      : await services!.zcodeTaskService.setTaskUnread({
          ...targetTask,
          unread: false,
          expectedUnreadAt,
        });
    reconcileTaskQueryCacheUnread(
      targetTask,
      typeof meta?.unreadAt === "number" ? meta.unreadAt : undefined,
    );
    bumpTaskListMembershipVersion();
  } catch (error: unknown) {
    // 失败时删除 overlay 并标脏 membership，让蓝点按 Host 权威值回来。
    rollbackTaskQueryCacheUnread(targetTask, previousUnreadAt);
    forgetSubmittedClear(entityKey, expectedUnreadAt);
    markTaskQueryCacheScopesStale([targetTask]);
    bumpTaskListMembershipVersion();
    logger.warn(
      `${logLabel}清除未读状态失败 workspace=${targetTask.workspacePath} taskId=${targetTask.taskId}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

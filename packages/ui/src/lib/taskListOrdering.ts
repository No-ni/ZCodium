import type { ZCodeTaskMeta } from "@zcode/shared";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";

export type TaskListTimeSortBy = "created" | "updated";

interface TaskListSortableItem {
  taskId: string;
  createdAt: number;
  updatedAt: number;
}

export function compareTaskListItemsByTime(
  left: TaskListSortableItem,
  right: TaskListSortableItem,
  sortBy: TaskListTimeSortBy,
): number {
  if (sortBy === "created") {
    if (right.createdAt !== left.createdAt) {
      return right.createdAt - left.createdAt;
    }
    if (right.updatedAt !== left.updatedAt) {
      return right.updatedAt - left.updatedAt;
    }
    return right.taskId.localeCompare(left.taskId);
  }

  if (right.updatedAt !== left.updatedAt) {
    return right.updatedAt - left.updatedAt;
  }
  if (right.createdAt !== left.createdAt) {
    return right.createdAt - left.createdAt;
  }
  return right.taskId.localeCompare(left.taskId);
}

/**
 * 两层任务排序：运行任务整体置顶并按创建时间稳定排序，非运行任务再服从用户的时间偏好。
 *
 * 并发运行的原 task 与 fork child 会交替刷新 updatedAt。若 running 层仍读取
 * updatedAt（包括次级排序），每个流式/工具事件都会让两行互换位置。
 * 运行层的成员既包括回合在跑的 task，也包括挂着后台工作（如动态工作流 run）的 task：
 * 后者回合已收口但活动时间仍被后台事件推进，不进运行层就会重演同一类换位。
 */
export function compareTaskListItemsWithRunningFirst<T extends TaskListSortableItem>(
  left: T,
  right: T,
  sortBy: TaskListTimeSortBy,
  isRunning: (task: T) => boolean,
): number {
  const leftRunning = isRunning(left);
  const rightRunning = isRunning(right);
  if (leftRunning !== rightRunning) {
    return leftRunning ? -1 : 1;
  }
  if (leftRunning) {
    if (right.createdAt !== left.createdAt) {
      return right.createdAt - left.createdAt;
    }
    // running 层禁止以 updatedAt 决胜；taskId 是不会随事件变化的稳定 tie-break。
    return right.taskId.localeCompare(left.taskId);
  }
  return compareTaskListItemsByTime(left, right, sortBy);
}

export function compareZCodeTaskListItems(
  left: ZCodeTaskMeta,
  right: ZCodeTaskMeta,
  sortBy: TaskListTimeSortBy,
): number {
  return compareTaskListItemsWithRunningFirst(left, right, sortBy, isTaskListRowActive);
}

/**
 * 组织类区域（项目内 / 未归类任务区 / 全局置顶区）按 Host 手动顺序排。
 *
 * 修复原因：旧口径「运行中自动置顶 + 其余按最近更新」让任务一完成/一更新就跳位，
 * 用户无法把重要任务稳定排在前面。手动顺序的唯一写者是 Host `tasks.sort_order`，
 * 运行、完成和时间更新都不改它，因此这里不再叠加 running-first 层。
 * 缺失 sortOrder 的旧行/旧服务回退既有时间序；已排序行排在未播种行之前，
 * 与 Host「迟到冷种子追加到已排序行之后」的播种规则一致。
 * 时间类视图（最近更新/时间线/按未读）不使用本比较器。
 */
export function compareTaskListItemsByManualOrder<T extends TaskListSortableItem>(
  left: T & { sortOrder?: number },
  right: T & { sortOrder?: number },
  sortBy: TaskListTimeSortBy,
): number {
  const leftOrder = left.sortOrder;
  const rightOrder = right.sortOrder;
  if (typeof leftOrder === "number" && typeof rightOrder === "number") {
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
  } else if (typeof leftOrder === "number") {
    return -1;
  } else if (typeof rightOrder === "number") {
    return 1;
  }
  return compareTaskListItemsByTime(left, right, sortBy);
}

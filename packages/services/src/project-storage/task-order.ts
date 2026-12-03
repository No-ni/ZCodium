import type { DatabaseSync } from "node:sqlite";
import { resolveWorkspaceKey } from "@zcode/shared";
import type {
  MoveTaskOrderInput,
  ProjectTaskRef,
  VirtualProject,
} from "#src/project-storage/contract.js";
import { OWNERSHIP_DECIDED } from "#src/project-storage/legacy-tasks.js";
import { assertRemoteTaskDirectories } from "#src/project-storage/remote-policy.js";

/**
 * 任务组织区域：置顶且未归档的行属于该 Host 的全局置顶区；其余行属于 project_id 指向的
 * 项目区（NULL 是未归类「任务」区）。区域只由行自身列派生，sort_order 只在同一区域内可比较；
 * 归档/删除行不参与排序。
 */
export interface TaskOrderRegion {
  hostId: string;
  pinned: boolean;
  /** pinned 区域忽略此值。 */
  projectId: string | null;
}

interface TaskOrderRowFacts {
  host_id?: unknown;
  project_id?: unknown;
  pinned?: unknown;
  archived?: unknown;
  deleted?: unknown;
  cli_deleted?: unknown;
  sort_order?: unknown;
}

interface TaskOrderRow extends TaskOrderRowFacts {
  workspace_key: string;
  task_id: string;
}

/** 仓储外单独调用（启动种子/命令复检）时自持写事务；已在事务内则复用。 */
function runInWriteTransaction(db: DatabaseSync, body: () => void): void {
  const own = !db.isTransaction;
  if (own) db.exec("BEGIN IMMEDIATE");
  try {
    body();
    if (own) db.exec("COMMIT");
  } catch (error) {
    if (own && db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function readTaskOrderRegion(row: TaskOrderRowFacts): TaskOrderRegion | null {
  if (Number(row.archived) === 1 || Number(row.deleted) === 1 || Number(row.cli_deleted ?? 0) === 1)
    return null;
  const pinned = Number(row.pinned) === 1;
  return {
    hostId: row.host_id == null ? "local" : String(row.host_id),
    pinned,
    projectId: pinned || row.project_id == null ? null : String(row.project_id),
  };
}

function sameTaskOrderRegion(left: TaskOrderRegion, right: TaskOrderRegion): boolean {
  return (
    left.hostId === right.hostId &&
    left.pinned === right.pinned &&
    (left.pinned || left.projectId === right.projectId)
  );
}

function taskOrderRegionSql(region: TaskOrderRegion): { sql: string; args: string[] } {
  const args = [region.hostId];
  const parts = [
    "host_id=?",
    "archived=0",
    "deleted=0",
    "coalesce(cli_deleted,0)=0",
    region.pinned ? "pinned=1" : "pinned=0",
  ];
  if (!region.pinned) {
    if (region.projectId === null) parts.push("project_id IS NULL");
    else {
      parts.push("project_id=?");
      args.push(region.projectId);
    }
  }
  return { sql: parts.join(" AND "), args };
}

function readTaskOrderRow(
  db: DatabaseSync,
  workspaceKey: string,
  taskId: string,
): TaskOrderRow | undefined {
  return db
    .prepare(
      "SELECT workspace_key,task_id,host_id,project_id,pinned,archived,deleted,cli_deleted,sort_order FROM tasks WHERE workspace_key=? AND task_id=?",
    )
    .get(workspaceKey, taskId) as TaskOrderRow | undefined;
}

/** 区域顶部插入值：已有最小 sort_order 减一；空区域从 0 开始。 */
function readTaskRegionTopSortOrder(
  db: DatabaseSync,
  region: TaskOrderRegion,
  exclude?: { workspaceKey: string; taskId: string },
): number {
  const { sql, args } = taskOrderRegionSql(region);
  const query = exclude ? `${sql} AND NOT (workspace_key=? AND task_id=?)` : sql;
  const row = db
    .prepare(`SELECT coalesce(min(sort_order),1)-1 AS n FROM tasks WHERE ${query}`)
    .get(...args, ...(exclude ? [exclude.workspaceKey, exclude.taskId] : [])) as
    | { n: number | null }
    | undefined;
  return Number(row?.n ?? 0);
}

/** 新建任务落顶部时按目标项目区（NULL = 未归类任务区）取起始值。 */
export function readNewTaskSortOrder(
  db: DatabaseSync,
  hostId: string,
  projectId: string | null,
): number {
  return readTaskRegionTopSortOrder(db, { hostId, pinned: false, projectId });
}

/**
 * 新任务首次入库时落到所属区域顶部。重复同步/ACK 已经有 sort_order 时保持原位置，
 * 因此历史行的后到事实不会把用户手动排序冲掉。
 */
export function ensureTaskSortOrderAtTop(
  db: DatabaseSync,
  workspaceKey: string,
  taskId: string,
): void {
  // 读 min 再写必须在写事务内：本函数是公开导出，调用方可能不在事务里，
  // 多窗口/多进程同时读到同一 min 会产生重号。已在事务内时复用，不重复 BEGIN。
  runInWriteTransaction(db, () => {
    const row = readTaskOrderRow(db, workspaceKey, taskId);
    if (!row || row.sort_order != null) return;
    const region = readTaskOrderRegion(row);
    if (!region) return;
    db.prepare(
      "UPDATE tasks SET sort_order=? WHERE workspace_key=? AND task_id=? AND sort_order IS NULL",
    ).run(readTaskRegionTopSortOrder(db, region, { workspaceKey, taskId }), workspaceKey, taskId);
  });
}

/**
 * 把任务放到其当前组织区域顶部：置顶/取消置顶与跨项目移动后都要重新落位，
 * 区域由更新后的行重新派生（置顶任务属于置顶区，归档行不排序）。
 */
export function placeTaskAtRegionTop(db: DatabaseSync, workspaceKey: string, taskId: string): void {
  // 与 ensureTaskSortOrderAtTop 同理：公开导出的读改写必须自持写事务，已在事务内则复用。
  runInWriteTransaction(db, () => {
    const row = readTaskOrderRow(db, workspaceKey, taskId);
    if (!row) return;
    const region = readTaskOrderRegion(row);
    if (!region) return;
    db.prepare("UPDATE tasks SET sort_order=? WHERE workspace_key=? AND task_id=?").run(
      readTaskRegionTopSortOrder(db, region, { workspaceKey, taskId }),
      workspaceKey,
      taskId,
    );
  });
}

/**
 * 启动时幂等初始化 sort_order（不新增迁移）：
 * - 区域内没有任何已排序行：按现有时间顺序 `cli_updated_at DESC, task_id` 写 0..n-1；
 * - 已有排序行：其余 NULL 行按同一时间顺序追加到末尾，再整体压紧，后发现的旧历史行
 *   不会跳到用户手动排序之上；
 * - 没有 NULL 行的区域完全不改写，重复启动无写入。
 * 只写 sort_order，不碰任何 cli_* 或更新时间列。
 */
export function seedTaskSortOrder(db: DatabaseSync): void {
  runInWriteTransaction(db, () => {
    const regions = db
      .prepare(
        `SELECT host_id,pinned,CASE WHEN pinned=1 THEN NULL ELSE project_id END AS project_id
        FROM tasks
        WHERE archived=0 AND deleted=0 AND coalesce(cli_deleted,0)=0
        GROUP BY host_id,pinned,CASE WHEN pinned=1 THEN NULL ELSE project_id END`,
      )
      .all() as Array<{ host_id: string | null; pinned: number; project_id: string | null }>;
    for (const row of regions) {
      // 旧版本新增行在启动对账后已有 host_id；残缺行留给对账处理，不在这里猜身份。
      if (row.host_id == null) continue;
      const region: TaskOrderRegion = {
        hostId: String(row.host_id),
        pinned: Number(row.pinned) === 1,
        projectId: row.project_id == null ? null : String(row.project_id),
      };
      const { sql, args } = taskOrderRegionSql(region);
      const pending = Number(
        db
          .prepare(`SELECT count(*) AS n FROM tasks WHERE ${sql} AND sort_order IS NULL`)
          .get(...args)?.n ?? 0,
      );
      if (pending === 0) continue;
      const ranked = db
        .prepare(
          `SELECT workspace_key,task_id FROM tasks WHERE ${sql} AND sort_order IS NOT NULL
          ORDER BY sort_order,cli_updated_at DESC,task_id`,
        )
        .all(...args) as Array<{ workspace_key: string; task_id: string }>;
      const unranked = db
        .prepare(
          `SELECT workspace_key,task_id FROM tasks WHERE ${sql} AND sort_order IS NULL
          ORDER BY cli_updated_at DESC,task_id`,
        )
        .all(...args) as Array<{ workspace_key: string; task_id: string }>;
      const update = db.prepare(
        `UPDATE tasks SET sort_order=? WHERE workspace_key=? AND task_id=?
        AND (sort_order IS NULL OR sort_order<>?)`,
      );
      [...ranked, ...unranked].forEach((entry, position) =>
        update.run(position, entry.workspace_key, entry.task_id, position),
      );
    }
  });
}

/**
 * 跨项目移动（D6）：保留原仓储的全部校验（同 Host、worktree、远端目录、缺 root 确认），
 * 移动后的行与 project_id 更新在同一写事务内落到目标区域顶部。项目读取由调用方注入，
 * 复检仍在事务内执行。
 */
export function moveTaskInRepository(
  db: DatabaseSync,
  input: { task: ProjectTaskRef; projectId: string; addMissingRoot?: boolean },
  readProject: () => VirtualProject,
  ownerHostId?: string,
): void {
  runInWriteTransaction(db, () => {
    const project = readProject();
    if (project.deleted) throw new Error("project.deleted");
    const task = db
      .prepare(
        "SELECT workspace_key,task_id,host_id,project_id,root_path,worktree_root FROM tasks WHERE workspace_key=? AND task_id=?",
      )
      .get(resolveWorkspaceKey(input.task), input.task.taskId) as
      | {
          workspace_key: string;
          task_id: string;
          host_id: string | null;
          project_id: string | null;
          root_path: string | null;
          worktree_root: string | null;
        }
      | undefined;
    if (!task) throw new Error("project.task-not-found");
    if (project.hostId !== (ownerHostId ?? "local") || task.host_id !== project.hostId)
      throw new Error("project.cross-host-move");
    // worktree 任务的 cwd 在受管根目录下，移动会把 worktree 路径变成别的项目的 root（§7.1）。
    if (typeof task.worktree_root === "string") throw new Error("project.worktree-task-immovable");
    assertRemoteTaskDirectories(ownerHostId, project, String(task.root_path));
    if (!project.roots.some((root) => root.rootPath === task.root_path)) {
      if (!input.addMissingRoot) throw new Error("project.root-confirmation-required");
      db.prepare(
        "INSERT INTO project_roots(project_id,root_path,position,is_primary) VALUES(?,?,?,?)",
      ).run(
        project.id,
        String(task.root_path),
        project.roots.length,
        project.roots.length === 0 ? 1 : 0,
      );
    }
    db.prepare(
      "UPDATE tasks SET project_id=?,handoff_pending=handoff_pending | ? WHERE workspace_key=? AND task_id=?",
    ).run(project.id, OWNERSHIP_DECIDED, resolveWorkspaceKey(input.task), input.task.taskId);
    // D6：只有项目归属真实变化才是跨区域放置，移动后的行落到目标区域顶部（同一写事务内）。
    // 修复原因：此前无条件落顶，把任务拖到自己所在项目的标题上（HEAD 是无操作）也会跳到顶部，
    // 同项目 moveTask 重试也不再幂等，与「移入别的项目才落目标区域顶部」的验收口径相违。
    if (task.project_id !== project.id) {
      placeTaskAtRegionTop(db, resolveWorkspaceKey(input.task), input.task.taskId);
    }
  });
}

/**
 * 单节点 + 锚点在 ONE 写事务内重排：复检来源/锚点区域，跨区域或已变化的提交报
 * task-order.stale-*；只压紧该区域为 0..n-1，不做全表写回。
 */
export function moveTaskOrderInRepository(
  db: DatabaseSync,
  input: MoveTaskOrderInput,
  ownerHostId?: string,
): void {
  const movingKey = resolveWorkspaceKey(input.task);
  const anchorKey = resolveWorkspaceKey(input.anchor.task);
  // 同节点提交是无操作：锚点就是自己时下面会把本节点过滤掉再找锚点，必然落到 stale-anchor，
  // 与「锚点已不在该区域」的语义不符。UI 已排除自拖，这里兜住直接 RPC 的调用方。
  // 只比较入参，放在事务外，避免为一次无操作拿写锁。
  if (movingKey === anchorKey && input.task.taskId === input.anchor.task.taskId) return;
  runInWriteTransaction(db, () => {
    const owner = ownerHostId ?? "local";
    const moving = readTaskOrderRow(db, movingKey, input.task.taskId);
    const movingRegion = moving ? readTaskOrderRegion(moving) : null;
    // 来源行消失、被删除/归档或已不属于本 Host 时，调用方的列表已过期。
    if (!movingRegion || movingRegion.hostId !== owner) throw new Error("task-order.stale-source");
    const anchor = readTaskOrderRow(db, anchorKey, input.anchor.task.taskId);
    const anchorRegion = anchor ? readTaskOrderRegion(anchor) : null;
    if (!anchorRegion || anchorRegion.hostId !== owner) throw new Error("task-order.stale-anchor");
    // 跨区域移动不是本命令职责：另一端可能刚把节点移走，按来源过期拒绝而不是静默应用。
    if (!sameTaskOrderRegion(movingRegion, anchorRegion))
      throw new Error("task-order.stale-source");
    const { sql, args } = taskOrderRegionSql(movingRegion);
    // NULL 排序值理论上已被启动种子补齐；仍排在末尾，避免半旧库上的未知行跳到锚点上方。
    const ordered = db
      .prepare(
        `SELECT workspace_key,task_id FROM tasks WHERE ${sql}
        ORDER BY (sort_order IS NULL),sort_order,cli_updated_at DESC,task_id`,
      )
      .all(...args) as Array<{ workspace_key: string; task_id: string }>;
    // 先移除本节点再定位锚点，与分组 move 的 splice 语义一致（同节点拖动等于无操作）。
    const destination = ordered.filter(
      (row) => !(row.workspace_key === movingKey && row.task_id === input.task.taskId),
    );
    const index = destination.findIndex(
      (row) => row.workspace_key === anchorKey && row.task_id === input.anchor.task.taskId,
    );
    if (index < 0) throw new Error("task-order.stale-anchor");
    destination.splice(index + (input.anchor.side === "after" ? 1 : 0), 0, {
      workspace_key: movingKey,
      task_id: input.task.taskId,
    });
    // 只把本区域的子序列压紧为 0..n-1；不动其它区域，也不改时间列。
    const update = db.prepare(
      `UPDATE tasks SET sort_order=? WHERE workspace_key=? AND task_id=?
      AND (sort_order IS NULL OR sort_order<>?)`,
    );
    destination.forEach((row, position) =>
      update.run(position, row.workspace_key, row.task_id, position),
    );
  });
}

import { Fragment, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectTask, ProjectSidebarProps } from "@/project-sidebar/contract.js";
import { TaskGroupTaskMenu } from "@/project-sidebar/TaskGroupTaskMenu.js";
import { TaskList } from "@/TaskList.js";
import { Button } from "@/components/ui/button.js";
import { useProjectTaskActions } from "@/project-sidebar/useProjectTaskActions.js";
import { ProjectTaskListContext } from "@/project-sidebar/ProjectTaskListContext.js";
import { compareProjectTaskRows } from "@/project-sidebar/view.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { timelineDateHeadings } from "@/project-sidebar/timelineDates.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { parseWorkbenchSessionDragPayload } from "@/v4/workbenchDragDrop.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

const EMPTY: ProjectTask[] = [];

/** 落点在行上半 = 插到锚点前，下半 = 插到锚点后；与分组视图的方向语义一致。 */
function dropSideOf(event: React.DragEvent<HTMLDivElement>): "before" | "after" {
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
}
export const ProjectTaskRow = memo(function Row({
  task,
  onSelect,
  refresh,
  variant,
  showFiles,
  renameOnDoubleClick = true,
  findRegionTask,
}: {
  task: ProjectTask;
  onSelect: ProjectSidebarProps["onSelectTask"];
  refresh(): Promise<void>;
  variant: "default" | "timeline";
  showFiles: boolean;
  renameOnDoubleClick?: boolean;
  /** 组织类区域的行查询；时间类视图不传，行也就不是排序放置目标。 */
  findRegionTask?: (key: string) => ProjectTask | undefined;
}) {
  const presentation = useContext(ProjectTaskListContext);
  const { remoteSessionId, rename, pin, archive, unread } = useProjectTaskActions(task, refresh);
  const workspaceKey = task.workspaceIdentity?.trim() || task.workspacePath;
  // 原因：每行订阅完整 activeTaskId 会让同工作区所有行随选择更新；只订阅自身选中态。
  const isActive = useZCodeSessionStore(
    (state) => state.workspaces[workspaceKey]?.activeTaskId === task.taskId,
  );
  const rows = useMemo(() => [task], [task]);
  const select = useCallback(
    () =>
      onSelect(task.workspacePath, task.taskId, task.workspaceIdentity, undefined, task.unreadAt),
    [onSelect, task],
  );
  const openFiles = useCallback(
    () => presentation.onOpenTaskFiles?.(task, remoteSessionId ?? undefined),
    [presentation.onOpenTaskFiles, task, remoteSessionId],
  );
  // 原因：内联 JSX 每次都会创建新引用，导致 TaskList 的 memo 比较失效。
  const organizationActions = useMemo(() => <TaskGroupTaskMenu task={task} />, [task]);
  const reorder = presentation.onReorderTask;
  const reorderEnabled = Boolean(findRegionTask && reorder && !presentation.isWebRemoteControl);
  const [dropSide, setDropSide] = useState<"before" | "after" | null>(null);
  const dragDepth = useRef(0);
  // 拖动 payload 只带工作区与 taskId；区域归属（Host/置顶/项目）从本区域已有行还原，
  // 不扩展共分屏拖拽合同。跨区域或跨 Host 的落点不接受，继续冒泡给项目节点走 moveTask。
  const resolveDragged = useCallback(
    (dataTransfer: React.DragEvent<HTMLDivElement>["dataTransfer"]): ProjectTask | null => {
      if (!findRegionTask) return null;
      const payload = parseWorkbenchSessionDragPayload(dataTransfer);
      if (!payload) return null;
      const dragged = findRegionTask(
        buildTaskEntityKey({
          taskId: payload.sessionId,
          workspacePath: payload.workspacePath,
          workspaceIdentity: payload.workspaceIdentity,
        }),
      );
      if (!dragged || buildTaskEntityKey(dragged) === buildTaskEntityKey(task)) return null;
      if (dragged.hostId !== task.hostId || dragged.pinned !== task.pinned) return null;
      if (!task.pinned && dragged.projectId !== task.projectId) return null;
      return dragged;
    },
    [findRegionTask, task],
  );
  useEffect(() => {
    if (!dropSide) return;
    const clear = () => {
      dragDepth.current = 0;
      setDropSide(null);
    };
    // Escape 或在其他区域松手时只有源节点收到 dragend；目标也要清除临时落点提示。
    document.addEventListener("dragend", clear, true);
    document.addEventListener("drop", clear, true);
    return () => {
      document.removeEventListener("dragend", clear, true);
      document.removeEventListener("drop", clear, true);
    };
  }, [dropSide]);
  const dropHandlers = reorderEnabled
    ? {
        onDragEnter: (event: React.DragEvent<HTMLDivElement>) => {
          if (!resolveDragged(event.dataTransfer)) return;
          event.stopPropagation();
          dragDepth.current += 1;
          setDropSide(dropSideOf(event));
        },
        onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
          if (!resolveDragged(event.dataTransfer)) return;
          // 修复原因：旧接线只有项目节点是放置目标，拖到同项目任务上会冒泡成一次
          // “移动到原项目”的无效提交，顺序纹丝不动；区内排序必须在这里截住。
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "move";
          setDropSide(dropSideOf(event));
        },
        onDragLeave: () => {
          // 子节点切换也会发 enter/leave；只在退出整行时移除落点提示。
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDropSide(null);
        },
        onDrop: (event: React.DragEvent<HTMLDivElement>) => {
          dragDepth.current = 0;
          setDropSide(null);
          const dragged = resolveDragged(event.dataTransfer);
          if (!dragged || !reorder) {
            // 修复原因：自拖不是合法锚点，但直接 return 会让 drop 冒泡到项目节点变成一次
            // moveTask 提交。这里消费掉事件，保证「无效落点顺序纹丝不动」；真正的跨区域落点
            // 仍不消费，继续冒泡走 moveTask 改归属。
            const payload = parseWorkbenchSessionDragPayload(event.dataTransfer);
            if (
              payload &&
              buildTaskEntityKey({
                taskId: payload.sessionId,
                workspacePath: payload.workspacePath,
                workspaceIdentity: payload.workspaceIdentity,
              }) === buildTaskEntityKey(task)
            ) {
              event.preventDefault();
              event.stopPropagation();
            }
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          const side = dropSideOf(event);
          void reorder({ task: dragged, anchor: task, side }).catch((cause) => {
            logger.warn("[project-sidebar] 任务排序未提交", cause);
            toast(String(cause));
          });
        },
      }
    : {};
  // 项目身份详情只由项目入口承载；会话行使用任务卡，不复用项目详情。
  return (
    // 每行独立渲染 TaskList，外层留白避免选中和悬停背景粘连。
    <div className="relative py-px" data-task-order-row={task.taskId} {...dropHandlers}>
      {dropSide && (
        <div
          aria-hidden="true"
          data-testid="project-task-drop-indicator"
          data-drop-position={dropSide}
          className={`pointer-events-none absolute left-2 right-2 z-20 h-0.5 bg-icon-blue ${dropSide === "before" ? "top-0 -translate-y-1/2" : "bottom-0 translate-y-1/2"}`}
        >
          <span className="absolute -left-1 top-1/2 size-2 -translate-y-1/2 rounded-full border-2 border-icon-blue bg-sidebar" />
        </div>
      )}
      <TaskList
        organizationActions={organizationActions}
        workspacePath={task.workspacePath}
        workspaceIdentity={task.workspaceIdentity}
        remoteSessionId={remoteSessionId ?? undefined}
        // pinnedTasks 只负责标识样式；TaskList 的真实渲染集合始终是 tasks。
        tasks={rows}
        pinnedTasks={task.pinned ? rows : EMPTY}
        activeTaskId={isActive ? task.taskId : null}
        isWorkspaceActive={presentation.activeWorkspaceKey === workspaceKey}
        mobileActiveTaskKey={presentation.mobileActiveTaskKey}
        onOpenFileTree={
          presentation.onOpenTaskFiles &&
          showFiles &&
          (!task.workspaceIdentity?.trim() || remoteSessionId)
            ? openFiles
            : undefined
        }
        showCreateButton={false}
        showFooter={false}
        showEmptyState={false}
        // 原因：旧接线只传排序，遗漏 timeline 样式，导致目录信息和空闲灰点消失。
        taskRowVariant={variant}
        hoverEnabled={!presentation.isWebRemoteControl}
        sortBy="updated"
        onSelectTask={select}
        onRenameTask={rename}
        onSetTaskPinned={pin}
        onArchiveTask={archive}
        isArchived={task.archived}
        onSetTaskUnread={unread}
        renameOnDoubleClick={renameOnDoubleClick}
      />
    </div>
  );
});

export function ProjectTaskRows({
  tasks,
  onSelect,
  refresh,
  kind = "project",
  showEmptyState = true,
}: {
  showEmptyState?: boolean;
  kind?: "project" | "pinned" | "timeline" | "unread";
  tasks: ProjectTask[];
  onSelect: ProjectSidebarProps["onSelectTask"];
  refresh(): Promise<void>;
}) {
  const { intl, locale } = useZCodeIntl();
  const presentation = useContext(ProjectTaskListContext);
  const chronological = kind === "timeline" || kind === "unread";
  const pageSize = chronological ? 20 : 5;
  const [limit, setLimit] = useState(pageSize);
  const [showAll, setShowAll] = useState(false);
  const ordered = useMemo(
    () => [...tasks].sort((a, b) => compareProjectTaskRows(a, b, kind)),
    [tasks, kind],
  );
  const regionByKey = useMemo(
    () => new Map(tasks.map((task) => [buildTaskEntityKey(task), task])),
    [tasks],
  );
  const regionRef = useRef(regionByKey);
  regionRef.current = regionByKey;
  // 原因：区域行集合每次渲染都是新数组，直接把 Map 传给行会打穿全部行 memo；
  // 查询函数身份固定，内容始终读最新区域行。
  const findRegionTask = useCallback((key: string) => regionRef.current.get(key), []);
  const manualOrder = !chronological && Boolean(presentation.onReorderTask);
  const visible =
    kind === "pinned" ? (showAll ? ordered : ordered.slice(0, 20)) : ordered.slice(0, limit);
  const hasMore = kind === "pinned" ? ordered.length > 20 : ordered.length > limit;
  const headings = chronological
    ? timelineDateHeadings(
        visible.map((task) => task.updatedAt),
        Date.now(),
        locale,
      )
    : [];
  // 原因：逐行复用 TaskList 后，空数组不再挂载旧空态；列表 owner 统一展示一次。
  if (!tasks.length)
    return kind === "pinned" || !showEmptyState ? null : (
      <div
        className="px-8.5 py-2 text-ui-base text-foreground-subtlest"
        data-testid="project-no-tasks"
      >
        {intl.formatMessage({
          id: kind === "unread" ? "taskList.noUnreadTasks" : "taskList.noTasks",
        })}
      </div>
    );
  return (
    <div
      className={kind === "pinned" || chronological ? "px-2" : undefined}
      data-testid={
        kind === "pinned"
          ? "project-pinned-tasks"
          : chronological
            ? `project-${kind}-tasks`
            : undefined
      }
    >
      {kind === "pinned" ? (
        // 原因：重构遗漏了原置顶区的外层留白，并把分区标题降成了辅助字号。
        <h3 className="px-2.5 py-1 text-ui-base font-medium text-foreground-subtlest">
          {intl.formatMessage({ id: "taskList.pinnedSection" })}
        </h3>
      ) : null}
      {visible.map((task, index) => (
        // 日期标题与行共用完整任务 key；跨日期段更新不能重挂载正在操作的任务行。
        <Fragment
          key={JSON.stringify([
            task.hostId,
            task.workspaceIdentity?.trim() || task.workspacePath,
            task.taskId,
          ])}
        >
          {headings[index] ? (
            <h3
              data-timeline-date-heading={headings[index].key}
              className="px-2.5 pt-2 pb-1 text-ui-base font-medium text-foreground-subtle"
            >
              {intl.formatMessage({ id: headings[index].id }, headings[index].values)}
            </h3>
          ) : null}
          <ProjectTaskRow
            task={task}
            onSelect={onSelect}
            refresh={refresh}
            variant={chronological ? "timeline" : "default"}
            showFiles={kind === "pinned"}
            // 按未读第一击会清未读并移除该行，第二击没有目标；该视图保留右键重命名。
            renameOnDoubleClick={kind !== "unread"}
            findRegionTask={manualOrder ? findRegionTask : undefined}
          />
        </Fragment>
      ))}
      {hasMore ? (
        <Button
          data-task-list-show-more="true"
          variant="ghost"
          size="sm"
          // 原因：分页入口误用辅助字号和次级颜色，与任务标题及空态不一致；仅交互时提亮。
          className="ml-8.5 h-auto p-0 text-ui-base text-foreground-subtlest hover:bg-transparent focus-visible:text-foreground"
          onClick={() =>
            kind === "pinned" ? setShowAll((value) => !value) : setLimit((n) => n + pageSize)
          }
        >
          {intl.formatMessage({
            id: kind === "pinned" && showAll ? "taskList.showLess" : "taskList.showMore",
          })}
        </Button>
      ) : null}
    </div>
  );
}

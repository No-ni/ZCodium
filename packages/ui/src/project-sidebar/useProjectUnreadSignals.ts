import { useEffect, useRef } from "react";
import type { ProjectTaskRef, WindowHostTaskUnreadSignal } from "@/project-sidebar/contract.js";
import { mutateProjectTask } from "@/project-sidebar/task-mutation.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  markTaskReadWithCompareAndClear,
  subscribeTaskContentReadIntent,
} from "@/hooks/taskReadClear.js";
import { onTaskNavigationCommitted } from "@/store/zcodeSessionStoreNavigation.js";
import { logger } from "@/logger.js";

/** 目录 Provider 是唯一消费者；只保存接收水位与在途命令，不另存一份未读状态。 */
export function useProjectUnreadSignals(
  scopes: Array<{ workspacePath: string; workspaceIdentity?: string }>,
  refresh: () => Promise<void>,
) {
  const services = useBaseWorkspaceServices();
  const scopeKey = JSON.stringify(scopes);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  const received = useRef(new Map<string, { updatedAt: number; status: string }>());
  // 同一任务的串行队列必须跨 effect 存活：effect 重跑（scopeKey/services 变化）后，
  // 旧实例未完成的 mark-unread 与新实例的重试仍共用一条链，避免迟到回包乱序落库。
  const taskQueuesRef = useRef(new Map<string, Promise<void>>());
  const taskKey = (target: ProjectTaskRef) =>
    JSON.stringify([target.workspaceIdentity?.trim() || target.workspacePath, target.taskId]);
  // 队列挂在组件级 ref 上：跨 effect 串行；命令自身负责校验当前记录是否仍然有效。
  const enqueueTaskCommand = (target: ProjectTaskRef, command: () => Promise<void>) => {
    const key = taskKey(target);
    const previous = taskQueuesRef.current.get(key) ?? Promise.resolve();
    const current = previous.then(command);
    const settled = current
      .catch(() => {})
      .finally(() => {
        if (taskQueuesRef.current.get(key) === settled) {
          taskQueuesRef.current.delete(key);
        }
      });
    taskQueuesRef.current.set(key, settled);
    return current;
  };
  useEffect(() => {
    let disposed = false;
    // 只记录在途写入期间是否发生了对该任务的查看入口（行导航提交或内容区点击/主动滚动）。
    // 不是第二份导航状态，也不参与「是否写未读」的判定。
    const pending = new Set<{ target: WindowHostTaskUnreadSignal["address"]; clicked: boolean }>();
    const ports = {
      service: services.zcodeTaskService,
      controller: services.windowControllerService,
    };
    // 修复原因：原「前台完成先不标 → 离开窗口补写 → 回到窗口且仍在面前时自动清除」整套机制
    // 依赖导航游标、活动 tab、activeTaskId 三条腿同时成立，任一不满足蓝点就永久保留，
    // 表现为「读过了又蓝」「蓝点卡在正打开的任务上」。现改为完成即未读：终态完成信号到达即写，
    // 不论用户是否看着；已读只由显式查看入口（任务行/会话内容区点击或主动滚动/通知/手机打开）按 CAS 合同触发。
    // spec: docs/ui/task-unread-state.md「被动标记未读（完成即未读）」「查看任务后清已读」。
    const markPendingRead = (target: WindowHostTaskUnreadSignal["address"]) => {
      for (const operation of pending) {
        if (taskKey(operation.target) === taskKey(target)) operation.clicked = true;
      }
    };
    // 导航提交与内容区点击/主动滚动都只登记意图，清读时复用完成写入回包的精确 marker。
    const navigation = onTaskNavigationCommitted(markPendingRead);
    const contentIntent = subscribeTaskContentReadIntent(markPendingRead);
    const receive = (signal: WindowHostTaskUnreadSignal) => {
      if (disposed) return;
      const target = signal.address;
      const key = taskKey(target);
      const previous = received.current.get(key);
      if (
        previous &&
        (previous.updatedAt > signal.updatedAt ||
          (previous.updatedAt === signal.updatedAt && previous.status === signal.status))
      )
        return;
      received.current.set(key, signal);
      const operation = { target, clicked: false };
      pending.add(operation);
      let committed = false;
      void enqueueTaskCommand(target, async () => {
        try {
          if (disposed) return;
          const meta = await mutateProjectTask(
            ports,
            target,
            { kind: "mark-unread" },
            target.remoteSessionId,
          );
          committed = true;
          if (disposed) return;
          // 在途写期间用户点击了该会话：只用本次写入回包的精确 marker 做 compare-and-clear，
          // 不用后续刷新读到的另一版 marker，避免慢读取清掉离开后的新完成。
          if (operation.clicked && meta?.unreadAt != null) {
            // 与用户入口共用同一份 overlay/CAS/回滚合同；commit 复用项目侧栏既有 mutation
            // 路由。只清本次 mark-unread 回包的 marker，终态后不再读取任意最新 marker。
            await markTaskReadWithCompareAndClear({
              targetTask: target,
              expectedUnreadAt: meta.unreadAt,
              previousUnreadAt: meta.unreadAt,
              commit: (expectedUnreadAt) =>
                mutateProjectTask(
                  ports,
                  target,
                  { kind: "mark-read", expectedUnreadAt },
                  target.remoteSessionId,
                ),
              logLabel: "[project-sidebar] 完成写入后点击清除未读时",
            });
          }
        } finally {
          // JS 同步结束处移除，防止回包处理已完成但 pending 尚存时丢掉新的点击事实。
          pending.delete(operation);
        }
      })
        .then(async () => {
          if (!disposed) await latestRefresh.current();
        })
        .catch((error: unknown) => {
          if (disposed) return;
          if (!committed && received.current.get(key) === signal) received.current.delete(key);
          logger.warn("[project-sidebar] 完成未读写入失败", { ...target, error });
          void latestRefresh.current();
        })
        .finally(() => pending.delete(operation));
    };
    const subscriptions = services.windowControllerService
      ? [services.windowControllerService.onDynamicTaskUnreadSignal()(receive)]
      : scopes.map((scope) =>
          services.zcodeTaskService.onDynamicWorkspaceEvent(scope)((event) => {
            if (
              event.type !== "workspace_task_list_changed" ||
              event.reason !== "task_status_changed" ||
              event.unreadSignal !== "background_terminal" ||
              !event.taskMeta ||
              (event.taskMeta.status !== "completed" && event.taskMeta.status !== "error")
            )
              return;
            receive({
              address: {
                taskId: event.taskId ?? event.taskMeta.taskId,
                workspacePath: event.workspacePath,
                ...(event.workspaceIdentity ? { workspaceIdentity: event.workspaceIdentity } : {}),
              },
              updatedAt: event.taskMeta.updatedAt,
              status: event.taskMeta.status,
            });
          }),
        );
    return () => {
      disposed = true;
      subscriptions.forEach((subscription) => subscription.dispose());
      navigation.dispose();
      contentIntent();
    };
  }, [services, services.windowControllerService ? "controller" : scopeKey]);
}
import { createContext } from "react";
import type { ProjectTask } from "@/project-sidebar/contract.js";

/** 列表展示配置只来自侧栏 owner；不承载 Host 行集合或会话运行态。 */
export const ProjectTaskListContext = createContext<{
  isWebRemoteControl?: boolean;
  activeWorkspaceKey?: string;
  mobileActiveTaskKey?: string | null;
  onOpenTaskFiles?: (task: ProjectTask, remoteSessionId?: string) => Promise<void>;
  onPin?: (task: ProjectTask, pinned: boolean, commit: () => Promise<unknown>) => Promise<void>;
  /**
   * 组织类区域（项目内/未归类任务区/置顶区）的手动排序提交。
   * 区域归属由行列表判定，Host 在写事务内复检；过期提交被拒绝后仍要刷新回 Host 事实。
   */
  onReorderTask?: (input: {
    task: ProjectTask;
    anchor: ProjectTask;
    side: "before" | "after";
  }) => Promise<void>;
}>({});

import type { MoveTaskOrderInput } from "#src/project-storage/contract.js";

/**
 * 任务组织顺序命令。从 IProjectService 的公开方法预算中拆出（architecture-policy
 * maxPublicMethods），仍由同一项目服务实例实现并通过同一 channel 暴露。
 */
export interface ProjectTaskOrderCommands {
  /** 同区域单节点 + 锚点重排；服务端复检引用与区域，过期提交报 task-order.*，调用方刷新。 */
  moveTaskOrder(input: MoveTaskOrderInput & { hostId?: string }): Promise<void>;
}

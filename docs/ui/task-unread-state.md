# Task Unread State

## 当前约束

- task 的未读真相源统一为 tasks-index membership `unreadAt`
- UI 蓝点、Dock badge、任务选择后的已读清除，都只围绕 `unreadAt` 工作
- task query row 通过 membership join 消费 `unreadAt`；旧 `taskUnreadByTaskId`、`taskListCache` 和
  `optimisticTaskListByTaskId` 不再作为侧栏判断依据
- `lastActivityAt` 只负责 Updated 排序，不参与未读推导或清除

## 按未读视图（2026-10-20）

- 侧栏筛选新增“按未读”，位于“最近更新”之后，使用 Bell 图标与原单选勾。
- 未读集合与系统角标共用 Host `ProjectTree` 选择器：只收非归档且有 `unreadAt`
  的任务；包含跨项目置顶、本地未归类、未删除项目的任务。排除其余孤儿、已删除项目
  和远端未归类任务。按 `hostId + (workspaceIdentity || workspacePath) + taskId` 去重。
- 复用最近更新的行、日期标题与 20/+20 分页，按 CLI 更新时间排序，不按未读时间或置顶重排。
  无结果显示“暂无未读任务”。通知开关只控制系统角标，不影响此列表。
- 视图偏好沿用现有客户端存储与同源窗口同步；切换不改变当前任务、项目/分组折叠或任务组织态。
- 打开任务沿用桌面和手机的已读流程。Host 提交后列表自动移除已读行；迟到清除继续遵守
  `expectedUnreadAt` CAS。当前聊天不因筛选结果消失而关闭。

```text
Host tasks-index.unreadAt → 共享 ProjectTree → 共同未读选择器 → 按未读列表 / 系统角标
桌面或手机打开任务 → 原有已读命令（CAS）→ Host 提交 → 共享树刷新 → 列表更新
```

SBV07：桌面验证菜单、更新时间顺序、分页、重载偏好、已读移除与空态；
手机 shared-host 验证触摸筛选、打开真实任务清未读、返回后空态，且不增加 Host。
选择器单测覆盖归档、项目可见性、置顶、远端完整身份与去重；GUI 保持 pending。

## 关键链路

### 主动标记未读

- 入口：task 右键菜单、Header more 菜单
- 动作：调用 `zcodeTaskService.setTaskUnread(..., true)`
- renderer 只对 query row 应用 `{ unreadAt }` 字段 overlay；成功后与 tasks-index membership 对账，
  禁止把返回的整个 task meta 覆盖 session activity/status

### 被动标记未读（完成即未读）

- 入口：Host 明确携带 `background_terminal` 的实时完成信号；普通 status、历史读取和 replay 不制造未读。仅 `completedSuccess`（且 Goal 已验证/无 Goal）与 `error` 产生该信号；`completedInterrupted` 表示用户主动停止、发新消息打断或新建对话时中断旧执行，不产生未读提醒。
- **完成即未读，不论用户是否看着**：终态完成信号到达即经原 mutation 路由写 tasks-index `unreadAt`，持久成功后刷新树，不先制造 UI 独有的未读。唯一目录 writer 不再按查看状态决定「先不标」。
- 因此任务在眼前跑完也会立刻在正打开的任务上亮蓝点，点一下或在内容区主动滚动才消。这是有意决策：蓝点含义是「**有结果且你还没查看**」，不是「后台有未看结果」。窗口被动回到前台（alt-tab、点任务栏恢复）但没点击或主动滚动该会话时保持未读。
- **已取消的中间机制**：原「前台完成先不标、只记一条前台完成 → 窗口失焦/最小化/页面隐藏时补写未读 → 回到窗口且该任务仍在面前时按补写 marker 自动清除」整套机制（`useProjectUnreadSignals` 的前台补记/离开补记/聚焦自动清除）已移除。它依赖导航游标、活动 tab、activeTaskId 三条腿同时成立，任一不满足蓝点就永久保留，是「读过了又蓝」的根因。查看状态不再参与未读**写入**判定。
- v4 sessions-index 重构后，后台运行态不再由旧 renderer monitor 持有；host
  `taskIndexSyncer` 只负责把 phase 终态收敛成 `task_status_changed`，不判断某个 renderer
  当前是否正在查看该 task。
- Main 的瞬时 `mobileTaskView` 经连接代际、序号和 bridge 身份验证后逐事件推送；宽窄屏共用上报，Web 不成为第二个自动写者。保留 `mobileViewState` 用于导航恢复。该上报继续服务导航恢复与手机已读，不再驱动桌面未读补记。
- 同一任务的完成写入和新查看读/CAS 在唯一 writer 内串行：在途点击只认该次完成写入回包的精确 marker；写入已结束时点击入口只用自身已知快照（任务行 marker 或 query cache），不读取点击后的任意最新 marker。慢读取不能清除离开后的新完成；重复有效查看状态不擦除手动未读。详细时序与 owner 换代合同见 [任务列表刷新语义](../task-list-refresh-semantics.md)。
- `task_status_changed` 本身仍不触发 membership 重拉；只有随后 `setTaskUnread` 发出的
  `task_meta_changed` 才驱动 task-index membership join 重新拉取 `unreadAt`。

### 查看任务后清已读（点击或主动滚动即已读）

**点击会话任意位置或主动滚动会话内容即已读**，所有入口等价，都走同一份 CAS 已读合同：

| 入口 | 说明 |
| --- | --- |
| 点任务行打开任务 | 含**重复点当前已打开的任务行** |
| 点击会话内容区域 | 浏览器确认 click/tap 且命中消息区任意子元素：点消息、点消息内按钮、选文字、点内容空白都算（触屏按下后滚动超过容差不算）。内容层 `min-h-full` 铺满滚动容器；命中滚动容器**自身**的只有原生滚动条与 `scrollbar-gutter` 预留槽，按下本身不算点击，随后的拖动/跳转按主动滚动入口处理 |
| 主动滚动会话内容区域 | 滚轮、触摸拖动、键盘滚动键（PageUp/PageDown/Home/End/空格等）给出方向明确的用户意图，或按住拖动原生滚动条期间收到 scroll，即触发；与点击共用同一 pane 地址、入口 marker、overlay、CAS 与回滚。自动贴底、滚动记忆恢复、历史前插和测高补偿等程序化滚动不登记用户意图，不算；只按住触摸或按下滚动条预留槽、尚未拖动时也不算 |
| 点系统通知打开任务 | 走正常已读流程，不再只激活任务。通知只带 `taskId`，坐标与 marker 先按 task query cache 权威行反查（`readTaskQueryCacheTargetByTaskId`），再回落 optimistic 池与 legacy `taskListCache` |
| 在手机上打开任务 | 桌面同步已读 |

不触发已读（保持未读）：切到别的任务/页面；窗口被动回到前台但没点击或主动滚动该会话；仅悬停；点滚动条预留槽但不滚动；流式自动贴底、切换会话后的滚动记忆恢复、历史前插与测高补偿等程序化滚动。

- 原生滚动条入口依赖平台把 `pointerdown` 派发给滚动容器（经典滚动条会）。若平台把滚动条交互交给合成器
  （overlay 滚动条）而不向页面派发指针事件，拖动滚动条无法被识别为用户滚动；这类平台以滚轮、触摸和键盘滚动为准。

- 桌面已读合同的唯一实现：`packages/ui/src/hooks/taskReadClear.ts` 的 `markTaskReadWithCompareAndClear`。
  任务行选中（`useWorkspaceTaskNavigation`）、通知点击（`useRootPlatformEffects`）、项目侧栏在途完成写回后的补清
  与会话内容区点击/主动滚动共用它，各入口只负责解析目标坐标和提交路由（`services` 或既有 mutation `commit`），不各写一份
  overlay/CAS/回滚。
- 会话内容区有两个已读入口：浏览器确认的 **click/tap** 与**用户主动滚动**。`ConversationTimeline` 的 pointerdown
  只登记候选并维持滚动意图，`onClickCapture` 命中内容子元素才发出点击已读；`handleScroll` 在用户意图窗口内
  收到 scroll 时调用同一个 `onMarkTaskRead`。触发口径只接受 wheel/touch/keyboard 给出的方向性意图
  （`awayFromBottom`/`towardBottom`），或 `unknown` 且指针仍按在原生滚动条上的拖动；触摸按住、按下预留槽
  这类「交互进行中但还没证明滚动」的状态不算。触摸按下后移动超过容差（或 `touchmove` 已判定滚动）会抑制
  平台补发的 click，但随后的用户滚动本身仍按主动滚动清读。程序化贴底、恢复、前插与测高补偿不设置用户意图，不清未读。
- 已读目标由 **pane 自己的会话绑定与 workspace scope** 生成（`SessionPane` 内的 `handleConversationMarkRead`）：
  `taskId = 已绑定 sessionId`，坐标带 pane 的 `workspacePath/workspaceIdentity`。不再由 shell 按 `activeTaskId`
  生成零参数回调，也不再经 `WorkbenchPane → SessionPane → ConversationTimeline` 逐层透传；因此分屏中其他已绑定
  真实会话的可见 pane 点击内容可清**自己**的未读，不会误清 shell 选中任务。`readOnly`、划词副屏和其他观察类
  pane 不是任务列表入口，不参与已读。
- 远程路由：手机远控 compact pane 使用 Root 注册的 base services（即目标 Host bridge）；桌面远端的 pane 按自身
  `remoteSessionId` 精确解析服务实例，断连时 fail-closed，回滚 overlay 并告警，绝不回退本地 base 或其他远端 attachment。
- marker 取值口径：任务行选中仍**优先用被点击行快照**（Controller 直供行不写 query cache），缺行快照才回退 query row；
  通知点击从 query row 与任务行快照取已知 marker；会话内容区点击/主动滚动用 pane 订阅的 Host task meta（`useIndexedTaskMeta`）
  与 query row 中**较大的已知 marker**。marker 由 repository 严格递增，较大值即更新的一次未读，避免用过期值发出无意义 no-op。
- 成功后按 tasks-index membership 对账并移除 overlay；失败时移除 overlay、重新拉取 membership，允许蓝点回来。
- 同一 task 的同一 marker 只提交一次清除：合同内按 entity key 折叠重复触发（通知/行/内容区点击或连续滚动事件可能命中同一 marker），
  失败时删除记录允许下一次点击或滚动重试。
- **重复点当前任务行同样触发已读**：不再要求「行内已有未读 marker 且发生了选中切换」才进入已读流程；无未读时是 no-op，不产生多余写入。
- **内容区点击/主动滚动 × 在途完成写回**：点击与主动滚动都经同一个 `handleConversationMarkRead` 调用
  `notifyTaskContentReadIntent` 接入 `useProjectUnreadSignals` 的在途 `clicked` 协同，与导航提交享有同一事实语义。
  完成写队列在回包后调用同一个 `markTaskReadWithCompareAndClear`，用本次写入返回的精确 marker 作为
  `expectedUnreadAt`（提交复用项目侧栏既有 mutation 路由），不读取入口触发后的任意最新 Host marker，因此不会清掉
  用户离开后另一轮完成写入的 marker。若入口不在任何在途写窗口内，则只使用 pane 入口快照
  （`useIndexedTaskMeta`）与 query row 的已知 marker；两者都尚未刷新到该 marker 时可能 no-op，蓝点留到快照更新后的下一次点击或滚动。
- **通知点击**不再裸 `setActiveTaskId`，复用同一 CAS 合同，蓝点不会卡在正打开的任务上。取数不能只读 legacy
  `taskListCache`：v4 正常桌面路径恒为 `null`（唯一写入方是 bot 频道，且被 `!== null` 门禁挡住），只读它会让后台任务
  的通知点击连激活都做不到、已读分支不可达。进入已读分支的条件是「任一权威快照解析到 marker」，不是「legacy 行快照自带数字 `unreadAt`」。
  通知只带 `taskId`，多 Host 同 ID 时仍按现有 query cache 首个命中反查坐标；多 Host 同 ID 的选址规则未单独扩展。
- desktop 定时任务执行会话复用相同已读合同：用户停留在 Automations route 时，scheduler 后台终态会把带
  `cronAutomationId` 的执行会话标记为未读；显式选择「不在项目中工作」的 automation 必须把执行会话归入
  canonical conversation workspace 的「任务」分区。点击蓝点或任务行必须从被点击 query row 读取
  `unreadAt`，按精确 `workspaceKey + taskId` 清除，不得依赖当前 active session，也不得因 cron identity 跳过。
- 该流程必须保留 sessions-index `lastActivityAt`，打开任务或清未读不得让历史任务跳到顶部
- 手机 Web 远控入口：任务首页点击的 `WebRemoteControlTaskTarget.unreadAt` 是本次用户可见快照。若存在，
  同 workspace 通过当前 bridge、跨 workspace 在目标 bridge 建立后调用
  `zcodeTaskService.setTaskUnread(..., false, expectedUnreadAt=task.unreadAt)`；不得依赖手机 Root 的
  query cache 水合状态。
- 手机已读使用 compare-and-clear：tasks-index 当前 `unreadAt` 仍等于 `expectedUnreadAt` 才清除；
  如果任务在点击后又产生新的终态未读，迟到的旧清除必须 no-op 并返回当前 meta。该比较与写入必须处于
  同一 repository 原子边界，不能在 Web/UI 先查后写。
- `unreadAt` 同时承担本次未读的 CAS marker；同一 task 每次写入未读时必须由 repository 在
  SQLite 写事务内生成严格递增值。系统时间不前进或回拨时使用上一值加一，禁止由调用方直接把
  `Date.now()` 当作唯一版本。清除 `unreadAt` 只改变未读 membership，不得重置 repository
  持久化的最后分配 marker。
- 手机已读写入失败不阻止打开任务，返回首页后重新采用 tasks-index 权威快照；desktop
  `useWorkspaceTaskNavigation` 的现有 query-cache overlay 与 `desktop-continuous` 链路保持不变。

## UI 读取口径

- 任务列表蓝点：task query row 的 joined `membership.unreadAt`
- 系统角标与按未读列表：共享 Host `ProjectTree` 未读选择器，但计数语义分叉——蓝点 = 全部
  未读，角标 = 本次 app 运行新增的未读（`countUnreadTasksSinceBaseline`，基线由
  `mergeBaselineForHostsInTree` 按 host 建立并吸收迟到上线的远端历史未读）。带历史未读
  启动时蓝点亮、角标 0 是预期形态，不是 bug。详见 `docs/desktop/windows-taskbar-unread-badge.md`

两个入口最终都只消费 tasks-index `unreadAt`；迁移期间可以复用聚合 helper，但不得回退旧
`taskUnreadByTaskId` 作为业务事实。

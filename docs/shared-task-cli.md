# 无项目工作区共享 CLI

## 目标与分配规则

本期将本地无项目执行工作区放入同一个 chat CLI。项目工作区继续按 workspace 分配；远端、插件管理和 MCP 状态探测保持独立。长期可将同一选择入口扩展到全部 session。CLI 进程共享不改变任务 cwd、配置发现、项目归属、两库持久化或输入队列。

Host 是进程选择与运行归属的唯一 owner。逻辑地址仍是 `workspaceIdentity?.trim() || workspacePath`，不能把进程池 key 写入业务身份、cwd 或数据库。一个 workspace 的所有 session 复用同一运行归属；首次分配时，没有未删除项目 roots/项目任务关联的本地 workspace 进入共享池，其余保留独立进程。同目录已有归属优先，不能因新建任务或组织态变化同时启用第二个 CLI。软删除项目保留的任务关联仍有效；默认任务迁移已清空关联，其残留 roots 不算项目归属。

已分配的 workspace 在该进程存活期间固定归属。无项目任务移入项目、项目之间移动、关闭页面、停止生成、session stop/restart 均不迁移 CLI。项目移动只改 project_id，必要时原子添加任务原目录为 root。同一项目可能包含多个运行归属。原 CLI 确认退出后撤销绑定，下次请求读取当前项目事实重新分配，不持久化最初的分类。

```mermaid
flowchart LR
  A[任务或工作区请求] --> B{Host 已有运行归属?}
  B -->|有| C[复用原 CLI]
  B -->|无| D[读取当前工作区项目关联]
  D -->|本地无项目| E[共享 chat CLI]
  D -->|项目或远端| F[workspace CLI]
  C --> G[session 独立执行]
  E --> G
  F --> G
```

## 通信与生命周期

- 一个物理 CLI 只有一个协议 client、request ID 分配器和一组消息监听。响应继续按 request ID 匹配。
- 会话消息按 session 登记路由；workspace 消息按显式 workspace/topic 路由。反向请求也须找到实际工作区；无可证实归属时拒绝，不回落到第一次连接的目录。
- 定时与闲时工具的列表、创建、更新、删除和暂停请求同样携带归属 workspace；列表的空业务参数、automationId 和绑定 session 字段不能作为复用首次目录的理由。新增字段只在能力协商成功后发送。
- 首次创建、冷恢复和订阅在发命令前登记 session 归属，确保首帧和初始化反向请求可路由。CLI 创建的派生会话必须显式携带工作区或可验证父链归属。
- 共享启动由同一个进程启动 Promise 合并；逻辑 workspace 释放不能取消其他 workspace 的启动。
- 草稿释放只尝试关闭该工作区的 deferred session，不关闭共享 CLI。逻辑运行归属保留至进程退出；页面订阅仍由原订阅 owner 释放。单 session 重启复用 session lifecycle，不扩大为进程重启。
- 显式进程重建和不可恢复的进程故障使该进程的全部 workspace 连接、订阅和 pending 失效。故障恢复确认须说明所有共用任务都会受影响。
- 旧进程退出和旧请求完成不能清理新一代的绑定。进程树释放失败时不得建立第二个实例。下一代启动仍通过现有初始化与历史优先恢复链路，不重放输入。
- desktop continuous 与 mobile replayable 保留既有 attachment、owner、序号与恢复语义。

### 进程空闲回收与安全封板

> 本机 CLI 的连续空闲回收和安全封板是 **ZCodium 定制**，不代表官方上游默认行为。本文件说明协议与进程管理实现；产品差异归属见[定制总表](specs/zcodium/product-boundaries.md)及[资源生命周期专题](specs/zcodium/network-and-storage.md#本机运行时与文档-mcp-资源生命周期)。

本机项目 chat、共享 chat、plugin 和 `mcp-status` lane 共用这套空闲协议。五分钟从 CLI 连续无驻留和保护工作时起算，不是最后一次用户点击后必在五分钟退出。Host 不按 session 或 pending RPC 数量独自裁定，也不对远端套用本机计时。

```text
Host 定时探测 → runtime/prepareShutdown(idleTimeoutMs=5min)
  ├─ CLI 同步汇总：resident sessions / session work / protocol lease /
  │   plugin operation / workspace generateText / pending client request /
  │   pending interaction / MCP inflight·订阅·OAuth·sampling /
  │   startup work / session lifecycle activation·restart work
  ├─ 有 blocker → 清空 candidate，{safe:false, blockers}
  ├─ 无 blocker 且未满窗口 → 首次记录 idleSinceAt，{safe:false,
  │                                      idleSinceAt, retryAfterMs}
  └─ 连续无 blocker 满窗口 → 同一同步片内设置封板 → {safe:true}
                     → Host 清理整棵进程树（复用 ownedProcesses/closing）
                     → 清理完成后下一次 getClient 才允许启动新一代
```

- CLI server 汇总同步 blocker，并在每次业务 admission 清空候选；指定的状态／生命周期观察与 `runtime/prepareShutdown` 不重置候选。私有 `runtime-idle` 模块只维护连续窗口和先封板、后返回 `safe:true` 的决策；不负责 dispatch 或关闭进程。
- Host 同域 `runtimeIdlePolicy.ts` 发送 observation 请求，不以超时淘汰 client，也不重置完整 TTL。CLI 返回 `retryAfterMs` 时按剩余窗口重探，有 blocker 或结果不明时保留进程并退避；旧 CLI 返回 method-not-found 时不再周期性尝试空闲回收。
- CLI 的候选刷新（server request finally、反向请求收口、session 去激活）读取保护事实失败时必须 fail-closed：清空候选并保留进程，异常不得逃逸成传输失败，也不得阻止反向请求 timeout/abort 的 Promise 结算。`runtime/prepareShutdown` 读取失败仍返回错误，不能把未知事实当成空闲而封板。
- `safe:true` 只对发起探测的同代进程有效。若回包丢失，只有同一 client 已收到明确封板拒绝才可作为替代证据；超时、断连、不支持或 unknown 本身不是退出批准。ProcessManager 保留探测身份、旧进程归属及有界进程树清理。探测结束后才由其他 observation 发现的封板同样有效：下一次空闲重查凭当前槽位同一 client 的严格封板事实转成同一 owner 的旧树清理，不重放该 observation；清理仍走 `ownedProcesses`/`closing`，失败保留归属供下一次主动获取重验。旧代探测的异常 rejection 先按当前代次忽略并 settle，不得据此 detach/cleanup 新代或标记 unsupported；未知 `error.code` 只作为诊断，不改变上述合同。
- ProcessManager 的主动 `getClient` 等待同代探测结束；被动 `getExistingClient` 在探测或封板时不返回该 client。Service 的 active-client 快路径不经过这个等待。封板后的拒绝只有同时满足 `runtimePreparingShutdown`（`-32034`）和 `data.reason="runtimeAdmissionSealed"` 才表示 dispatch 前未准入；非 observation 请求可经正式入口重取一次（chat 与 mcp-status 在能证明原 workspace 归属时按原 workspace，plugin 走管理入口），重取本身不再重试。原 workspace 归属只取协议显式事实：workspace ref、顶层 workspaceId、conversation/sessions-index/workspace-config topic、commands/query 的 sessionId；再按该 client 已登记的 workspace/session 归属回查。显式事实冲突、未登记，或共享连接有两个 workspace 而无法唯一命中时不重取；唯一 workspace 回退只在完全没有显式事实时保留。重试参数原样传递（含 `clientMode`），desktop-continuous 与 web-remote-replayable 不互换。chat 目前使用 `getReadOnlyClient` 重取，该路径不经过 `getExecutionClient` 的 provider/model 就绪门禁，不能据此推断模型执行就绪已覆盖所有入口。超时、断连和已经接受的输入一律不重放。
- blocker 覆盖整棵进程下所有逻辑 workspace。session lifecycle 的 activation/restart 与在途去激活即使没有 resident record 仍计为工作；MCP 连接、调用、订阅、交互、探测收口按原 owner 提供阻塞事实，单纯保留空闲连接不等于繁忙。单 session 驻留 TTL、MCP lease 空闲释放与物理 CLI 连续空闲回收互不替代。
- 确认旧树退出后沿用冷恢复、历史优先和原订阅路径；不重放输入，旧 continuation 不能复活旧 runtime。

### 清理失败后的恢复

`ownedProcesses` 是旧进程树归属的唯一事实源；`closing` 只登记正在执行的清理，成功和失败都移除对应 Promise。普通启动请求发现已退休但仍受管的进程时，重新执行一次有界清理；并发请求共用该次结果。被动查询不会触发清理或启动。空闲重查或迟到 observation 发现封板时也复用同一清理入口，不另建第二套回收路径。清理失败继续保留旧归属和绑定，不能仅凭根进程 exit 启动第二棵树。整棵树确认退出后才释放绑定，重新读取当前项目归属；不重放用户输入。

```mermaid
stateDiagram-v2
  运行中 --> 清理中: 协议故障或显式释放
  清理中 --> 待核验: 残留或无法核验
  待核验 --> 清理中: 下一次主动获取连接
  清理中 --> 未分配: 确认旧树已退出
  未分配 --> 运行中: 按当前项目归属启动
```

Windows 物理 CLI 改为启动前建立独立 Job Object：通过创建属性直接将挂起 CLI 纳入 Job，Host 接管后才允许执行并发布可用。托管失败中止启动，不降级到按 PID 推断进程树。每个物理 CLI 对应一个 Job，单 session 生命周期不终止 Job。原生进程宿主持有不可继承的 Job 控制句柄并监测 Host；Host 或宿主意外退出均触发整组终止。

```text
Host admission → 原生宿主 → 创建时归入 Job（挂起） → Host 确认 → 恢复执行
关闭：EOF → 1800ms 正常收尾 → TerminateJobObject → 确认 active processes = 0
```

Job 托管是 Windows 清理的唯一归属证据。清理不再调用 CIM/PowerShell/taskkill，也不根据退出观察时间重新发现后代。协议失效、CLI 根退出、Job 清空分别报告；只有确认 Job 清空并完成有界宿主退出诊断后才释放绑定。根 PID 与宿主 PID 分开记录，网络采集与 CLI 生命周期使用真实 CLI PID。宿主异常退出而没有投递 empty 时，先等旧宿主退出，再按唯一 Job 名核验；Job 不存在或活动成员为零才允许释放，核验失败保留归属供下次主动请求重试。

原生宿主与 Host 使用独立控制通道；stdio 继续只承载原 App↔CLI 协议。启动 ready 之前不得有 CLI 业务执行；取消或通道断开关闭 Job。正常关闭预算从请求发起固定，重试不续期、也不缩短已开始的正常收尾窗口。Host 预算耗尽只返回未完成并保留归属，不能解释为清理成功。宿主在控制端消失时使用 Job 的终止能力收口，不依赖后续用户请求。

macOS/Linux 保留进程组与已登记成员边界。没有数据库迁移，旧实例随 App 关闭，新机制只在下一次启动生效。第三方已有 Job 的嵌套、Windows 原生托管与退出异常需实机补验；容器模拟和 Wine 运行不等同于 Windows 实机。进程管理不能影响 desktop continuous / mobile replayable 的输入和订阅恢复规则。

验收补充：EOF 后 1400–1500ms 正常收尾不提前强杀；启动即创建后代仍受 Job 托管；root 退出后后代仍被清理；控制通道或 Host 消失触发回收；PID 复用不作为寻址依据；多个实例并行退出不启动 PowerShell；启动取消不留下挂起 CLI；托管失败不得执行 CLI；重复关闭不续期；共享恢复仅一代、独立项目与移动归属正确。

## 影响与实施顺序

改动层为 commit-effect / recovery。必须检查 ProcessManager、AgentService 消息接线、TaskService 草稿释放/进程重建、Host 项目事实注入、CLI 初始化反向请求与全局 transport 排队。任务目录、项目移动存储、CommandInbox 与单 session 生命周期保持原 owner。

| 用户入口               | 既有提交路径                                | 本次检查点                            |
| ---------------------- | ------------------------------------------- | ------------------------------------- |
| 全局新建、预热、发送   | Project.prepareSession → AgentService → CLI | 独立目录、共享进程、并发启动          |
| 打开历史任务、手机查看 | V4 subscribe → 同一 Host                    | 首帧归属、恢复、continuous/replayable |
| 停止、审批、重启任务   | session 命令/lifecycle                      | 仅影响目标 session                    |
| 拖入项目               | Project.moveTask                            | cwd 与活跃运行归属不变                |
| 放弃草稿               | releaseWorkspacePreparation                 | 不回收共享进程                        |
| 故障恢复               | restartWorkspaceProcess                     | 全部关联 workspace 换代               |

实施：先登记用例与运行时回归，再实现统一进程选择；随后改消息路由、释放/换代与恢复文案；最后做类型、lint、架构、CLI 和桌面/手机验证。新模块使用受控契约。没有可用 codegraph，调用关系依据精确符号和文本检索；架构 services/session 当前为 legacy，门禁通过不代表运行语义已证明。

## 验收场景

| ID      | 准备与操作                             | 必须断言                                           |
| ------- | -------------------------------------- | -------------------------------------------------- |
| STCLI01 | 两个独立目录无项目任务并发启动并发送   | 同一个 PID；目录、回复、状态分别正确               |
| STCLI02 | A 工作，创建并放弃草稿 B               | A 的 PID、订阅和执行不变                           |
| STCLI03 | A、B 共用 CLI，停止/重启 A             | B 继续工作；A 使用同 PID、新 session generation    |
| STCLI04 | A 移入项目，继续发送，再完全重启 CLI   | 存活期间 PID 不变；下一次按当前 workspace 关联分配 |
| STCLI05 | 共享进程退出/显式恢复                  | 所有关联任务旧订阅失效；恢复无重复输入与迟到污染   |
| STCLI06 | 项目 workspace、远端与共享任务同时存在 | 项目/远端隔离；workspace 身份与 cwd 不串           |
| STCLI07 | 手机与桌面查看两个共享任务             | 同一 runtime；手机重连只恢复对应订阅               |

验证证据与未覆盖边界见 [覆盖矩阵](testing/conversation-session-e2e-coverage-matrix.md#无项目工作区共享-cli-stcli)。候选用例保留 pending，实跑通过不代表已人工转正。项目→无项目没有现有产品入口，不新增；删除项目仍保留任务归属。主题、locale 不产生不同的进程规则，只验证涉及恢复提示的共享 UI。

## 共享连接的协议约束

Host/CLI 通过 runtime/capabilities 协商 sessionWorkspaceRouting。协商后初始化偏好与子代理配置反向请求携带实际 workspace；旧 Host 不接收新增字段。共享 CLI 必须支持此能力，否则显式拒绝执行。V4 command、订阅和 command 查询由 session owner 管理并发，不再被另一 session 的长请求阻塞；单 session CommandInbox 的顺序与 ACK 契约不变。

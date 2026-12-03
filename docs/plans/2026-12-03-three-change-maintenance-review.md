# 三项定制的代码外审与维护优化

审查日期 2026-12-03。工作树对照 `main` / `origin/main` 的本地快照 `72b3f9196`，升级差异对照本地官方 `v4.0.0`（`a4b444514`）。审查覆盖三份原方案对应的实现、契约和回归证据。 [侧栏原方案](2026-12-02-sidebar-unread-hover-manual-order.md) · [图片原方案](2026-12-02-image-policy-global-enforcement.md) · [空响应原方案](2026-12-02-empty-model-response-recovery.md)

本批审查开始时有 75 个已跟踪变更、18 个未跟踪文件。其中生产 TypeScript 改动为 47 个已有文件、4 个新文件。47 个已有文件中，32 个在本批之前与官方基线相同。优化优先考虑能恢复这些文件的改法，同时保留必要的状态所有者、类型契约和回归证据。

**建议先修续写分类、内容区手势和未读回归用例，再做等价收敛。** 空响应保留现有恢复机制，合并两层必须一致的终止分类。图片保留句柄工厂的统一投影。侧栏保留 Host 单写者，把已读合并到一个入口，减少壳层与 pane 之间的回调传递。排序优先确认过期命令的定义，当前无需新增一份排序状态。

## 侧栏未读、右键与排序

### 点击已读

- **优先修内容区的手势判定。** `ConversationTimeline` 在 `pointerdown` 阶段就清未读。接入该回调的触屏 pane 从消息元素起手滚动或长按，会先执行清读。应在浏览器确认 click/tap 后发出已读意图，滚动条继续走原有滚动逻辑。TSL46 当前把事件直接派给滚动容器，恰好命中 `target === currentTarget` 的分支，清读断言无法证明目标。seed 已经发起一轮，现在的用例却先等待初始 marker 为 `null`，可能抢到未读写入前的窗口或直接超时。改为等待 seed 完成且未读、真实点击清除、再完成并断言新 marker，然后分别用内容子元素点击、触摸滚动、滚动条和任务行核对 Host 与界面。MRO03 的前台完成断言也需一起更新。 [手势判定](../../packages/ui/src/v4/ConversationTimeline.tsx#L1024) · [TSL46](../../packages/desktop/test/e2e/conversation-session/task-management/manual-review/pending/conversation-session-sidebar-unread-on-completion.test.ts#L59) · [MRO03](../../packages/desktop/test/e2e/helpers/web-remote-unread-scenario.ts#L147)
- **共用一个 CAS 入口，并保留点击与完成的因果关系。** 当前共享函数在无 marker 时直接返回。内容区点击没有接入在途完成写入的 `clicked` 协同，写入已到 Host、列表快照未到时会漏清。任务行通过导航提交可覆盖部分窗口，完成队列又另发了一次清读 CAS。建议保留任务行看到的 marker，在途点击只认本次完成写入返回的精确 marker，并让队列调用同一提交路径。使用完整任务地址路由。避免用点击后的慢查询读取并清除任意最新 marker，否则可能清掉用户离开后的另一轮完成。最小回归为延迟写入回包或列表刷新，测试点击能清该轮、迟到的旧 CAS 保留下一轮，覆盖内容区、任务行及通知。 [共享 CAS](../../packages/ui/src/hooks/taskReadClear.ts#L114) · [完成写队列](../../packages/ui/src/project-sidebar/useProjectUnreadSignals.ts#L75) · [未读验收](../specs/zcodium/acceptance.md#zc4-unread-01-任务未读判定)
- **把完整会话的点击意图落在已绑定该会话的 pane。** 当前壳层生成零参数回调，经 `WorkbenchPane`、`SessionPane`、`V4ChatPane` 到 timeline，而且 `WorkbenchPane` 只为 shell 当前任务注入回调，其他分屏 pane 的点击无法清自己的未读。建议由已有会话绑定和 workspace scope 构造完整地址，再接共享 CAS。这能收回壳层的回调组装及部分中转，同时阻止清错任务。通知入口单独保留，验收已明确它只带 `taskId`，需要用样本验证多 Host 同 ID 时的选址，当前证据只证明缓存查找接受首命中。 [壳层回调](../../packages/ui/src/app-shell/WorkspaceShellLayout.tsx#L1612) · [分屏门控](../../packages/ui/src/v4/WorkbenchPane.tsx#L429) · [通知缓存查找](../../packages/ui/src/hooks/taskReadClear.ts#L34)

### 右键菜单和操作条

保留两种行的 `modal={false}` 与键盘焦点守卫。这项改动局部、维护成本已低。TSL44 补右键未读标记的原始路径，用真实外部点击、菜单项与 Esc 关闭后检查移出收起，同时保留真实 Tab 焦点和归档确认的断言。触屏无 hover 的常驻分支是既有交互，建议在专题文档明确其例外。 [行操作条](../../packages/ui/src/TaskListItem.tsx#L439) · [TSL44 候选](../../packages/desktop/test/e2e/conversation-session/task-management/manual-review/pending/conversation-session-task-row-context-menu-hover.test.ts#L103)

### 手动排序

- **保留现有持久化和协议形状。** `tasks.sort_order`、Host 写事务、`ProjectTree` 投影、同一区域的单节点加锚点、已有拖拽 payload 和 `state:projects` 广播都值得保留。可把新行核准与区域落顶集中在排序 owner 的同一事务入口，并让历史补入走稳定时间播种。当前 `writeRecord` 对 NULL 行落顶，冷开后才镜像进索引的历史任务可能随导入顺序变化。先补带旧任务的冷开回归，再明确怎样区分新建与历史补入。TSL45 的未归类区域之外，补项目内、置顶区以及一次取消归档。 [索引写入](../../packages/services/src/session/taskIndexRepo.ts#L903) · [区域播种](../../packages/services/src/project-storage/task-order.ts#L175) · [排序验收](../specs/zcodium/acceptance.md#zc4-order-01-任务手动排序)
- **按区域成员定义过期。** 当前命令以提交时的区域为准，拒绝不存在、归档、Host 不符或已分属不同区域的来源/锚点。两项仍同区的移动会串行应用，两项一起换区后也可能在新区接受旧命令。建议将验收写成具体触发条件，并明确前一种可合并的同区移动按提交时锚点串行生效。如产品要求拦截后一种旧区域意图，命令只需携带预期区域，复用现有事务比对。按位置版本拒绝任何同区并发属于更强的产品规则，待确认后再扩契约。双端回归覆盖两次同区移动、锚点已移出，以及来源和锚点一起换区。 [命令形状](../../packages/services/src/project/task-order-contract.ts#L7) · [事务复检](../../packages/services/src/project-storage/task-order.ts#L284)

## 全局图片策略

**保留 `createRuntimeModel` 的统一出站投影和 `media-budget.ts` 的既有计算。** 主 turn 仍拥有预检、续接增量和步数状态，compact 与目标验证保留投影后事件的既有口径。记忆提取/dream 的手工投影可继续由闸门承接；恢复各入口分别投影会重新引入漏管。 [句柄工厂](../../apps/zcode-cli/packages/core/src/runtime/methods/runtime-model.ts#L46) · [投影计算](../../apps/zcode-cli/packages/core/src/runtime/helpers/media-budget.ts#L297)

- **先澄清旧 Host 的兼容口径。** `HEAD` 的记忆链已显式做能力筛选和 40 MiB 投影，sampling 与 workspace 生成没有这层聚合预检。统一闸门因此保持了记忆链的兜底，也扩展了无 resolver 时 sampling/workspace 的预检范围。建议采用现行规格的统一兜底，并在原方案和代码注释注明变化。辅助请求的图片策略关闭了最新用户图保护，但最终 40 MiB 检查仍会保护最新真实用户媒体并可能拒绝；超预算图应占位的承诺要明确适用预算。先补无 resolver 的辅助历史媒体超限、最新用户附件超限两条出站断言，再决定是否调整最后一道保护。 [辅助入口](../../apps/zcode-cli/packages/core/src/runtime/methods/sample-model.ts#L83) · [投影与 40 MiB 保护](../../apps/zcode-cli/packages/core/src/runtime/helpers/media-budget.ts#L315) · [现行规格](../specs/zcodium/image-request-policy.md#管控范围所有出站模型请求)
- **收窄「已投影」的作用范围。** 当前布尔 Symbol 覆盖调用上下文，`settle(request)` 看到标记就放行，无法区分同一上下文内的另一组输入。属于结构性缺口，现有生产嵌套调用待证。建议以最终出站的 `messages` 引用绑定一次投影，保留既有上下文跨异步迭代传播的机制。off-peak 换票浅拷贝请求对象，仍引用同一 `messages`，因此不能只比对 `ModelRequest` 对象身份。覆盖同一输入经父子双层只投影一次、换票与 `bind()`、同一上下文中另一组带图输入仍投影。标记落回现有出站句柄或媒体模块后，可移除辅助 barrel 的导出和对应架构例外。 [结算标记](../../apps/zcode-cli/packages/core/src/runtime/helpers/media-policy-layer.ts#L34) · [换票流包装](../../apps/zcode-cli/packages/core/src/runtime/off-peak/model-binding.ts#L118)
- **继承测试断言实际请求体。** 当前 child 接线已有覆盖，但 resolver 仍在多处通过可选字段手工转交。保留 child 各自的状态，把同一 bootstrap owner 下的父级策略依赖构造合并到已有路径；CLI subagent 保留本地继承。优先将现有「字段相等」测试升级成假 Provider 请求体断言，分别覆盖 subagent、脚本 actor、workflow facade，验证父子步数隔离与父级中途改设置；补 sampling/workspace 辅助预算及无活动会话的兜底场景。现行边界下，无活动会话独立 app 的 Host 设置需要新的协议来源。 [bootstrap 接线](../../apps/zcode-cli/packages/bootstrap/src/app/create-app.ts#L819) · [子代理继承测试](../../apps/zcode-cli/packages/core/tests/subagent-image-policy-inheritance.test.ts#L73) · [脚本继承测试](../../apps/zcode-cli/packages/bootstrap/tests/script-workflow-child-runtime.test.ts#L478)

## 模型空响应

- **优先修输出上限的识别漂移。** 当归一化原因是 `other`、原始标记是 `" MAX_TOKENS "`、无文本和工具调用且有计费时，adapter 修剪空格并转小写，识别为输出上限并跳过空响应重发。Core 读取原值再精确匹配，未认出输出上限，规则 B 把它判为错误，本应进入续写。最小补丁是在 CLI 现有共享纯函数位置统一 `max_tokens` / `max_output_tokens` 和异常终止白名单，Provider 原始标记仍供既有诊断读取。`model_context_window_exceeded` 在成功截断和异常超窗中的处理有既有优先级，应由现有路径继续决定。假 Provider 用同一个 finish 样本贯穿两层，断言请求层不加发、续写到原预算及耗尽终态，并对小写、大小写和空格变体做同组断言。 [adapter 守卫](../../apps/zcode-cli/packages/adapters/src/model/runner-diagnostics.ts#L492) · [Core 精确匹配](../../apps/zcode-cli/packages/core/src/runtime/methods/turn-output-token-continuation.ts#L52) · [Core 空响应分支](../../apps/zcode-cli/packages/core/src/runtime/methods/model.ts#L711)
- **沿用分层恢复和业务错误优先级。** adapter 继续处理完全空响应的一次物理重发，Core 继续处理已展示思考尾段的流恢复和输出上限续写。零计费规则 A、业务错误扫描、摘要的 `preserveProviderStreamBoundaries` 和单次尝试预算各有独立约束。两层共享终止分类和输入样本，保留各自的动作，CLI 统一文案前缀与 UI 的旧文案兼容均保留。用 billed 首次空、第二次有正文验证旧事件不残留。用 thinking-only 验证丢弃尾段、恢复进度与最多 10 次恢复。当前测试只要最终拒绝就能过，无法证明恢复次数。 [重发门禁](../../apps/zcode-cli/packages/adapters/src/model/runner-stream.ts#L648) · [思考-only 定向测试](../../apps/zcode-cli/packages/core/tests/runtime-model-anomaly.test.ts#L189) · [空响应验收](../specs/zcodium/acceptance.md#zc4-empty-01-模型空响应)
- **分别核对拒绝分类和报表用量。** adapter 将 raw `refusal` 排除在重发外。Core 的内容过滤识别未包含 `refusal`，归一化为 `other` 时可落入普通空响应提示，验收应明确实际终态或复用既有安全提示。其他未启用 preserve 的辅助调用也可能多一次物理请求，需在适用范围登记。另确认，被重发丢弃的计费响应没有把 usage 带入失败状态，而 Core 的用量回退读失败事件。建议先在已有失败事件上传递 Provider 已报告的数字，由用量 owner 用两次计费样本核对物理记录与逻辑汇总。是否将失败请求并入报表口径单独决定，避免扩大运行态修改。 [拒绝分类](../../apps/zcode-cli/packages/adapters/src/model/runner-diagnostics.ts#L500) · [Core 内容过滤分类](../../apps/zcode-cli/packages/core/src/runtime/helpers/model-errors.ts#L27) · [失败状态](../../apps/zcode-cli/packages/adapters/src/model/empty-completion-retry.ts#L43) · [用量回退](../../apps/zcode-cli/packages/core/src/runtime/methods/usage-observability.ts#L64)

## 实施顺序与文档归属

1. **先锁定行为。** 修终止分类和内容区手势，更新已有未读场景并补关键回归。优先用现有 CLI 测试与 TSL44/45/46、MRO03 覆盖相关链路，实际桌面和手机回放再更新覆盖状态。
2. **再收回传播层。** 图片只分一次投影和父级策略接线，已读只分一次点击意图和 CAS 提交，排序复用 Host 命令和广播。逐项比较生产源码改动清单与 `HEAD`、官方 `v4.0.0`，记录恢复到基线的文件与保留的新增边界。图片和空响应都触及 CLI 模型路径，建议分别评审，避免重试语义变更和投影收敛混在同一个补丁里。
3. **现行规则放回原专题。** 未读、手动排序、图片和流恢复分别维护自己的规格。项目服务合同只保留命令形状、路由和错误语义，存储合同保留列、写入所有权与事务。历史设计与 skill 通过链接指向现行规则，验收和覆盖矩阵只记录各自的场景与证据。 [未读](../ui/task-unread-state.md) · [排序](../ui/task-grouped-view.md) · [项目服务合同](../../packages/services/src/project/CONTRACT.md) · [存储合同](../../packages/services/src/project-storage/CONTRACT.md) · [流恢复规格](../../apps/zcode-cli/docs/design/v2/model/stream-error-retry.md)

## 验证状态

- 本次复跑本地工作树新鲜度、架构变更检查和 Git 空白检查。架构检查为 0 违规。`project` / `project-storage` 已受管，通用 `ui` 和 `zcode-cli` 仍为未受管根目录，本批两个新增文件依赖定向例外。 [架构覆盖](../../architecture-policy.yaml#L159) · [本批例外](../../architecture-policy.yaml#L2162)
- 前序批次记录了定向 CLI、类型检查、Lint 和 E2E 夹具的检查结果。CLI 全量套件存在已记录的基线失败，跨包定向验证要先确认 bootstrap 加载了当前源码生成的 core/adapters dist。TSL44、TSL45、TSL46 仍是候选，Electron、手机远控、实际 SSH/WSL 与真实 Provider 验收待实测。本次外审的触发路径来自源码，运行结果以对应测试为准。 [前序验证记录](../specs/zcodium/maintenance-history.md#2026-12-03-侧栏未读右键悬停手动排序--图片策略全网--空响应规则-b)

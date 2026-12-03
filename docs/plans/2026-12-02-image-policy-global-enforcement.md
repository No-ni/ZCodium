# 图片请求策略全局出站管控方案

状态：待评审。本文是产品行为方案（含机制绑定点），不是实现规格。评审通过后，行为契约按项目规则**原位更新**到已有图片处理专题文档（见第十节），不新建平行规格。

## 一、问题

### 1.1 用户可见现象

「偏好设置 → 基础设置 → 高级配置 → 图片处理」的预算（默认单张 Base64 150 KB、最长边 1440 px、单次总量 2 MB / 20 张、连续无新图按步淘汰）**只对主会话生效**。

子代理（Agent 工具派生的子任务）读取图片后，模型请求体携带接近原始尺寸的图片，触发上游网关 **413（请求体过大）**，子任务失败。用户已配置预算，但子任务不受控。

### 1.2 触发条件

任何**不是从主会话 turn 边界发出**的模型请求，今天都不受图片策略管控：

| 路径 | 现状 |
| --- | --- |
| 子代理 child runtime（Agent 工具） | 只有能力投影 + 40 MiB 全媒体预算；单图可达 5 MB base64 / 2000 px（Read 层固定守卫），几张即超上游请求体限制 |
| legacy workflow child / 动态工作流 actor | 同上 |
| MCP Apps sampling | **无任何媒体投影**，App 传入的图片原样出站 |
| workspace 文本生成（Host 可传任意消息） | **无任何媒体投影** |

### 1.3 根因（功能逻辑）

策略执行是「**每个调用点自觉投影 + 每个 runtime 工厂自觉传 resolver**」的opt-in 结构：

- 设置 resolver 只注入主 runtime（`create-app.ts`）。三处 child runtime 工厂都传了 `imageProcessorPort`，**漏传 `resolveModelImagePolicy`** → child 的 turn 循环整段跳过图片策略。
- 辅助投影由各消费者手工调用：compact、memory、目标完成验证记得做；sampling、workspace 没做。

**根因是靠记性，不靠结构。** 调用点和工厂只会越来越多，缺口必然复发。

### 1.4 内部对照（同类问题已修过一次）

准入端口与重试预算曾经也只注入 turn 上下文，结果 WebSearch / WebFetch / 压缩 / 标题等**九处调用点全部绕过闸门**。当时的修法（`runtime-model.ts` 句柄工厂注释原文）：

> 现在这两个字段在句柄工厂绑定一次；……没有逐调用退出口：想不受闸门约束的 runtime 本来就不带准入端口。

已核实：全仓 `runtime.modelFactory(` **只有 `createRuntimeModel` 一个调用者**——所有出站模型句柄必然经过这一个工厂，是可证明的完整收口点。图片策略照抄这个成熟模式即可。

### 1.5 覆盖现状

现有验收 ZC4-IMAGE-01 只覆盖主会话。子代理、workflow、sampling、workspace 的图片出站**无任何验收覆盖**。

## 二、目标与非目标

### 目标

1. 任何接入策略的 runtime 发出的**所有出站模型请求体**，图片单张大小、张数、总体积均按同一份实时设置管控。
2. 子代理获得完整语义（含按步淘汰），**各自独立计数**，不推进、不写入父会话状态。
3. 管控成为**结构保证**：未来新增调用点不需要记得做投影。
4. 主会话 turn 语义零变化。

### 非目标

1. 不改 Read 层固定守卫（决策 D2）；原图、聊天历史、落盘附件不变。
2. 不改设置页、Host 协议、持久化字段；无数据迁移。
3. 不改 40 MiB 全媒体预算；PDF / 视频不施加图片预算；签名帧坐标引用原子置换规则不变。
4. 不改辅助语义（字节/张数预算，无按步淘汰，不保护历史图）。
5. 不调整策略默认值与校验范围。
6. 不改上游 adapter / contracts；不动准入、重试预算、会话类型的既有绑定与层合并顺序。

## 三、已确认决策

| 编号 | 决策 | 结论 |
| --- | --- | --- |
| D1 | 子代理语义 | **完整策略**（整形 + 字节/张数预算 + 按步淘汰），每个驻留 runtime 独立计数。已确认 |
| D2 | Read 层 | **维持固定守卫不动**（20 MB 输入 / 5 MB base64 / 2000 px / token 预算）。管控在出站请求副本上完成。已确认 |
| D3 | 管控机制 | **句柄工厂单闸门**：turn 边界保留完整语义并打「已结算」标记；其余一切调用由句柄层投影网兜底；resolver 结构性继承到三处 child 工厂。**本次评审核心，待确认** |

## 四、行为规格

### 4.1 请求分类与管控语义

| 请求类型 | 单图整形 + 字节/张数预算 | 按步淘汰 | 最新真实用户图保护 | 淘汰状态 |
| --- | --- | --- | --- | --- |
| 主会话 turn | ✓ | ✓ | ✓ | 主 runtime 自有（现有） |
| 子代理 / workflow child / dwf actor 的 turn | ✓ | ✓ | ✓（任务 prompt 是文本，工具图全部可淘汰） | **各自 runtime 独立**，互不推进 |
| compact / memory / 目标验证 / 标题 / recall / sampling / workspace 等辅助 | ✓ | ✗ | ✗ | 无状态 |
| 旧 Host / 独立 CLI（无 resolver） | 仅能力投影 + 40 MiB | ✗ | ✗ | 不变 |

### 4.2 单闸门机制

```text
Host 设置 ── resolver（每次请求实时读取）──┬─ 主 runtime（现有注入）
                                          └─ 子代理 / workflow child / dwf actor（补继承，各 1 行）

出站请求唯一通道：createRuntimeModel 句柄
  ├─ turn 请求：turn 边界完整投影（步数暂存/续接增量/保护/预检，现有逻辑逐字不动）
  │             → 预检通过、commit 之后打「已结算」标记
  └─ 其余一切调用：句柄层投影网
        上下文已标记 → 放行（turn / compact / 验证已在自己边界投影）
        未标记       → 辅助语义投影：能力 + 单图整形 + 字节/张数预算 + 40 MiB
        无 resolver  → 放行（旧 Host 兼容，行为不变）
```

硬规则：

1. **没有逐调用退出口。** 接入策略的 runtime 发出的任何请求，要么在 turn/compact/验证边界完成投影并标记，要么被网投影。唯一不受控的 runtime 是本来就没接策略的（旧 Host / 独立 CLI）。
2. **外层优先。** 子代理继承父模型句柄时，子的网在外层：子的 resolver 生效，投影后打标记，父的内层网见标记放行。沿用既有 `RUNTIME_LAYER_APPLIED` 的调用上下文标记技法（模块私有 Symbol，不改 contracts 类型；async generator 跨 `next()` 传播由既有调用上下文机制解决）。
3. **标记必须在 commit 之后。** 预检失败不标记、不提交状态（现有语义）。
4. **无图零开销。** 消息不含图片时不触发 resolver（既有门控），纯文本请求零 Host 往返。
5. 投影逻辑**零新增**，全部复用现有媒体预算函数；新增的只是绑定层。

### 4.3 子代理与 workflow 的继承语义

- 三处 child 工厂补传与主 runtime **同一个** resolver（实时读取 Host 设置，不是旧快照）。
- 子代理 turn 循环与主会话共用同一请求方法，补传后自动获得完整策略；淘汰状态按驻留 runtime 隔离（现有 WeakMap），冷恢复、新分支、新 Agent 不持久化投影状态。
- 子代理最新真实用户消息是任务 prompt（文本）→ 无受保护图片：超预算工具图按批淘汰置换占位；单图无法达标时置换占位，**不报错中断任务**。
- 子代理的 compact 等辅助任务随 resolver 继承自动获得辅助语义预算。

### 4.4 设置生效与设备语义

- 修改设置「应用」后，主会话与所有 child 的**下一次含图请求**即按新值投影（resolver 实时读取）。
- 桌面与手机同一 Host attachment 共用同一设置来源；手机 replayable 冷恢复不持久化投影状态，按当前策略重新投影（现有语义）。

### 4.5 请求记录语义（核实后事实）

- 主 turn 的 `ModelRequest` 事件记录**逻辑输入**（投影前，`turn-model-step.ts` 现有行为）；最终线上内容由 adapter 请求记录统计（spec「请求记录统计最终明文图片」的落点）。两者均不变。
- compact / 目标验证的事件记录**投影后**消息（现有行为），保留其显式投影，仅加标记避免网重复投影。
- workspace / sampling 的事件（如有）记录逻辑输入，线上由网投影——**与 turn 同一模式**，无需为事件一致性额外接线。

## 五、场景矩阵

| 场景 | 修复前 | 修复后 |
| --- | --- | --- |
| 主会话 turn | 完整策略管控 | **不变** |
| 子代理 turn 读图 | 仅能力 + 40 MiB，单图至 5 MB base64 → 413 风险 | 完整策略，独立计数 |
| workflow child / dwf actor 读图 | 同上 | 同上 |
| MCP Apps sampling 带图 | 无投影，原样出站 | 辅助语义投影 |
| workspace 文本生成带图 | 无投影 | 辅助语义投影 |
| compact / 目标验证 | 显式辅助投影 | **不变**（加标记防重复投影） |
| memory 提取 / dream / loop | 显式辅助投影 | **不变**（机制移入网，语义相同，净减代码） |
| 标题 / recall / 连通性探测 / 输入预测 / git commit | 纯文本 | **不变**（网无图时 no-op） |
| 旧 Host / 独立 CLI | 能力 + 40 MiB | **不变** |
| Read 层 / 原图 / 聊天历史 / 设置持久化 | 固定守卫 / 不变 | **不变** |

## 六、不变行为清单

以下均为硬约束，评审与验收需逐项确认：

1. 主会话 turn 的步数暂存/commit、续接增量切片、最新用户图保护、预检拒绝错误码、请求记录：逐字不变。
2. 辅助语义：字节/张数预算、无按步淘汰、不保护历史图、不写主对话淘汰状态。
3. 40 MiB 全媒体预算；PDF / 视频不施加图片预算；签名帧与坐标引用原子置换。
4. Read 层固定守卫与附件输入预算错误码。
5. 原图、聊天历史、设置持久化不变；不迁移历史配置。
6. 设置页布局、Host 协议、默认值与校验范围不变。
7. 旧 Host / 独立 CLI（无 resolver）行为不变。
8. 准入 / 重试预算 / 会话类型的绑定与层合并顺序不变；网是新增层，不改既有层语义。
9. 桌面 / 手机同一 Host attachment；冷恢复、新分支、新 Agent 不持久化投影状态。
10. 用户取消：abortSignal 贯穿投影，预检失败不提交状态。

## 七、残留缺口与已知边界

| 边界 | 说明 | 处理 |
| --- | --- | --- |
| **旧 Host / 独立 CLI** | 无 resolver，子代理仍只有能力 + 40 MiB | 有意兼容边界（现 spec 已声明「不提供整个图片策略的旧/独立 Host 不接管图片策略」），不变 |
| **Read 层历史图片体积** | Read 仍按固定守卫产出至 5 MB base64 的图进入历史与落盘 | D2 决策：管控只作用于请求副本。历史体积优化是独立议题 |
| **事件记录口径** | turn / workspace / sampling 事件记录逻辑输入；未来若新增「事件需记录最终线上内容」的路径，须在自己边界显式投影 | 网只保证线上受控；记录口径由各事件边界负责（现有分工） |
| **off-peak 重试** | 每次 attempt 过网重新投影 | 罕见路径，仅 CPU 开销；语义幂等 |
| **子代理淘汰与缓存** | 淘汰当次可能降低 Provider 前缀缓存命中 | spec 已声明，不承诺具体命中量 |

## 八、风险与代价

### 8.1 子代理视觉上下文淘汰

长任务子代理连续无新图达到步数后，旧图置换为文字占位——与主会话同一取舍。换来的是请求体受控、413 消失。子代理重新 Read 同一张图会产生新结果并重置计数（现有语义）。

### 8.2 Host 设置读取次数

含图请求每次读取一次 Host 设置（主会话现有行为，child 新增）。纯文本请求零往返。相对模型调用时延可忽略。

### 8.3 包装层工程风险

网必须完整复制 Model 描述符、`bind()` 重包、freeze，照抄 `withOutermostRuntimeLayer` 现成模板；async generator 上下文传播用既有 `runWithModelInvocationContext`。单测逐项覆盖（第九节 E12）。

### 8.4 重复投影

标记避免重复；即使漏标记，投影语义幂等（预算已满足不再淘汰、已整形图重整形），只多一次整形开销，不会出错。

### 8.5 监控口径

子代理 413 失败下降（改进）；子代理请求记录的最终图片数/体积从「接近原图」变为「策略内」，数据侧如有按请求体体积的统计需知会生效版本。

### 8.6 实施约束（工程评审核对点）

1. 标记必须在投影 commit 之后；预检失败路径不标记。
2. 网绑定在 runtime 调用层与 off-peak 包装**之间**；不改 `RUNTIME_LAYER_APPLIED` 外层优先语义。
3. compact / 目标验证**保留**显式投影（其事件记录投影后消息是现有行为），只加标记。
4. memory loop 删除手工投影时，`imagePolicyRuntime` 参数与 `project-memory-extraction` / `project-memory-dream` 两处传参同步清理。
5. 三处 resolver 继承各加回归断言（本仓同类教训：Explore 权限服务、WebFetch http 端口都是漏继承出的 bug）。

## 九、验收场景

| 编号 | 场景 | 期望 |
| --- | --- | --- |
| E1 | 子代理 Read 超预算图组（假 Provider） | child 请求体单张 ≤ 单张上限、总量 ≤ 总量预算、张数 ≤ 张数上限；超限按批淘汰置换占位 |
| E2 | 子代理连续无新图步骤 | 按步淘汰生效且独立计数；父会话下一次请求不受 child 步数影响 |
| E3 | 子代理重新 Read 同一张图 / 新工具图 | 计数重置（与主会话同语义） |
| E4 | workflow child / dwf actor 读图 | 同 E1 |
| E5 | MCP sampling 超尺寸图 | 辅助投影（整形/淘汰），无按步淘汰 |
| E6 | workspace 文本生成带图 | 线上受投影；事件记录逻辑输入（与 turn 同模式） |
| E7 | 设置中途调整并应用 | child 下一次含图请求按新值投影 |
| E8 | 主会话 ZC4-IMAGE-01 现有全部场景 | 逐字回归（20/21/22 张、步数淘汰、重读重置、设 0、续接增量、ID 拒绝全量回退、预检拒绝、最新用户图保护、PDF/视频） |
| E9 | compact / memory / 目标验证 | 辅助语义回归：字节/张数预算、无按步淘汰、不保护、不写主状态 |
| E10 | 旧 Host / 独立 CLI（无 resolver） | 主/child 行为不变（能力 + 40 MiB） |
| E11 | 纯文本子代理 | 零策略读取，行为不变 |
| E12 | 子代理继承父模型句柄；`bind()` / off-peak 重试 | 子 resolver 生效、外层优先；bind 后网仍在；重试 attempt 仍受控 |
| E13 | 子代理单图无法达标（如 WebP 不能压到上限） | 文字占位，任务不报错 |
| E14 | 用户取消 / abort | 投影随 signal 中止，不提交残留状态 |

E1–E7、E12、E13 为本次新增覆盖（当前完全缺失）；E8–E11、E14 为回归保护。桌面与手机两条链路使用同一策略事实，E1/E2 需分别验证实时链路与快照恢复后语义一致（手机冷恢复按当前策略重新投影）。

## 十、配套变更清单

按项目规则，行为变更**先改文档再改代码**，已有功能原位更新、不建平行规格。

| 项 | 位置 | 动作 |
| --- | --- | --- |
| 定制登记 | `docs/specs/zcodium/product-boundaries.md` | 原位改第 24 行「高级配置：图片处理」摘要：管控范围从主会话扩到全部出站模型请求（含子代理 / workflow actor），辅助语义不变 |
| 图片处理契约 | `docs/specs/zcodium/image-request-policy.md` | 原位改：「主会话」措辞改为「每个驻留 runtime 各自计数」；「请求投影与兼容」节补单闸门口径（turn 边界完整语义 + 句柄层辅助网、无逐调用退出口、无 resolver 放行）；更新流程图；辅助消费者清单补 sampling / workspace |
| 验收场景 | `docs/specs/zcodium/acceptance.md` | ZC4-IMAGE-01 增补子代理 / workflow actor / sampling / workspace 场景（第九节 E1–E7、E12、E13） |
| 案例目录 | `docs/conversation-session-case-catalog.md` | 核对第 3 行 ZC4-IMAGE-01 摘要，按需补「子代理出站」口径 |
| E2E 覆盖矩阵 | `docs/testing/conversation-session-e2e-coverage-matrix.md` | 验收扩展后按 e2e-case-lifecycle 更新 ZC4-IMAGE-01 候选描述 |
| 维护状态 | `docs/specs/zcodium/maintenance.md` | 验证后按需更新已知限制（第七节边界） |
| 维护历史 | `docs/specs/zcodium/maintenance-history.md` | 记录执行范围、结果与未测项 |

已核对**无需改动**的引用：`apps/zcode-cli/docs/design/v2/message-attachments.md`「413 请求体防线」以链接委托图片契约，措辞仍准确；`docs/agents/runtime-boundaries.md` 无媒体策略内容；`packages/ui/src/advanced-configuration/CONTRACT.md` 仅链接契约，不变。

## 十一、实施范围与顺序（功能层面）

1. 登记定制总表，原位更新图片处理契约与验收场景。
2. 新增投影网与标记助手（`core/src/runtime/helpers/media-policy-layer.ts`，约 60 行，复用现有媒体预算函数）；在 `createRuntimeModel` 绑定（runtime 层与 off-peak 之间）。
3. turn 边界（`methods/model.ts`）、compact 请求边界（`methods/compact-summary-model-request.ts`）、目标验证边界（`methods/target-completion-verification.ts`）commit 后打标记；三处现有投影逻辑逐字不动。
4. memory loop 删手工投影与 `imagePolicyRuntime` 参数（`memory/memory-agent-loop.ts` + `helpers/project-memory-extraction.ts` / `project-memory-dream.ts`）。
5. 三处 child 工厂补 resolver 继承：`methods/subagent.ts`（`this.resolveModelImagePolicy`）、`bootstrap/src/app/workflow-facade.ts` 与 `script-workflow-child-runtime.ts`（`deps.appOptions.resolveModelImagePolicy`），各 1 行 + 中文原因注释。
6. 补齐第九节新增覆盖与回归保护（网单测、继承断言、现有 `media-budget.test.ts` 等套件全绿）。
7. 类型检查、Lint、变更架构检查；按实际执行报告结果。
8. 隔离工作树 + 假 Provider 实测验收场景；验证后更新维护状态与维护历史。

涉及文件共 11 个（核心新增约 60 行，其余为 1–6 行接线与净清理）。MCP sampling 与 workspace 生成**零代码改动**（网自动覆盖）。不涉及协议、持久化、迁移、上游 adapter / contracts、设置默认值。不提交、不推送、不打包，除非另行获准。

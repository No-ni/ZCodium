# MCP 状态批量查询控制面

## 背景

MCP 设置页需要展示当前配置中各 server 的状态。旧方案在设置页初次加载时逐个执行真实连接检查，容易让 UI 刷新触发大量 control-plane 请求，也会把“配置状态展示”和“主动健康检查”混在一起。

## 目标

- 设置页打开、自动刷新及 OAuth 回访（轮询或回到前台）只读配置与已有状态；没有现存 `mcp-status` client 时不启动 CLI，也不逐个检测 server。
- 手动「刷新」或启用后的显式批量检查才可以启动独立的 `mcp-status` lane。它与 `plugins/*` 管理进程共用内部 cwd `getDataBaseDir()/.zcodium/plugin-workspace`（默认 `~/.zcodium/plugin-workspace`），但不共用 client、stdio 或进程树；慢探测及超时回收不占用插件管理进程。
- 桌面与手机设置经同一目标 Host 服务；desktop main、relay 不另存 MCP 运行态。

## 协议和数据流

`mcp-status` 是 Host 的进程 lane，不是另一条 CLI 命令。设置页都走现有 `mcp/list`；没有注册 `mcp/probe`，也没有独立的单 server 检测入口。

```text
设置页（当前 workspace + enabled MCP）→ McpSyncService.listWorkspaceMcpServerStatuses
  → AgentService.listMcpServerStatuses
    ├─ 自动 status：只找现存 mcp-status client → 同目标已有快照／空表
    └─ 显式 connect：获取 mcp-status client、登记实际目标 → 校验配置与信任 → 批量探测
  → 当前 workspace／epoch 的设置行投影
```

- 设置页显式传入从本地配置解析的 `mcpServers`，包括 `.agents/mcp.json` fallback 解析出的条目；不能用控制面 cwd 下的配置代替它。CLI 以实际请求 workspace 发现插件配置，用与 session create/resume 相同的转换规则处理显式 MCP 输入；未传 `mcpServers` 时沿用 CLI 自身配置。未信任的工作区声明从连接输入剔除。
- `mode=status` 不创建进程、探测或授权登记，不切换探测目标，不因超时淘汰 client，也不做封板后的 client 重取。没有现存 client 时 Host 返回空 `statuses` 与 `probe.executed=false`；有 client 时仅查看匹配目标的既有快照或 lease。`executed=true` 只表示执行了协议请求，不代表握手成功。
- `mode=connect`（协议缺省值）才从当前配置发起探测。Agent 端设置探测模块持有目标摘要、gate、revision、探测引用和已释放快照；解析、可信声明和严格返回形状仍由 `mcp/list` handler 负责。物理回收遵循[共享 CLI 的空闲封板](../shared-task-cli.md#进程空闲回收与安全封板)，不以请求归零代替安全判定。

### 新 Host 与旧 Agent

新 Host 请求 `includeProbeMetadata`，CLI 只在收到该字段的启用值时返回 `probe` 与尝试主动释放；未请求时仍返回 `{ statuses }`，沿用兼容租期。旧 Agent 明确拒绝可选字段时，Host 按拒绝字段兼容重试一次，但有两个例外：

- `status` 被拒绝 `mode` 时返回稳定的 `ZCodeAgentMcpStatusModeUnsupportedError`；不得省略 `mode` 退回默认 `connect`。UI 停止同类自动轮询，手动「刷新」仍可检测。
- 显式 `mcpServers` 含 workspace 声明而旧 Agent 拒绝该字段时，不得删除声明静默重试。

没有 CLI 的释放确认，Host 不自行推断 `released`。这些是新 Host 的保护，不表示旧 Host 也只读。

### 显式探测的释放

- CLI 在完整握手和状态采集收口、同步连接池事实无调用、订阅或交互阻塞时，只释放该次探测登记的引用。无引用连接由池的既有宽限期回收；释放失败不能返回已释放确认。
- 待 OAuth 授权或其他交互期间保留引用。即使为授权链接提前返回，后续连接及释放仍归同一次探测，不依赖设置页打开或另设卸载清理。新显式探测可以切换目标并使旧 gate 失效；旧 revision 的结果不能接管新探测。
- 观察只看匹配的目标摘要（含 workspace 身份、cwd、显式配置与 metadata 选项）。同一代已收口且安全的探测可在观察时补做引用释放，不为此新建 gate。CLI 确认释放时返回 `probe.released=true` 和释放时间；它确认的是引用，不是子进程已经退出。UI 保留上次检测快照，不把它当作实时连接。

### 官方 MCP 的反向授权路由

Host 在每次显式 `mcp/list` connect 发出前，通过现有 client 工作区登记表记录实际探测目标，兼容重试时也重新登记。`mcp-status` CLI 的内部 cwd 只决定进程载体，不替代目标工作区身份。

```text
设置页 → Host 登记探测目标 → mcp-status CLI 的 mcp/list
                           → 官方 MCP 反向授权 → 校验登记归属与 Origin → 当前凭证
聊天 CLI → 原有 active runtime 归属校验（独立于探测 lane）
```

只有 Host 已确认的 `mcp-status` lane、合法的 `interaction/requestOfficialMcpAuthHeaders`
请求且 `consumer=mcp-server`（含缺省值）使用登记表路由，不要求与该项目的聊天 client 相同。
禁止将探测 client 写成聊天 owner，禁止在反向请求中补登记；其他请求、通知和旧聊天 client
继续执行原来的归属检查。未登记工作区、不同 identity、非法参数、其他 consumer 与不可信
Origin 不得通过该路径读取凭证。登记随 client 退出清理；切换项目不改写已登记目标的身份，
连接切换、OAuth 取消与 UI 迟到结果丢弃继续由现有 owner/epoch 规则控制。

Host 的路由拒绝日志只保留 lane、阶段、错误码和请求关联信息；不增加凭证缓存、计时器或重试。

2026-10-30 回归：候选 `settings/mcp/manual-review/pending/mcp-official-auth-routing.test.ts`
在 `official-mcp-auth-final` 中 3/3 通过，覆盖桌面、390px 手机、真实控制面进程的项目切换、
重建与五类恶意反向请求。精确覆盖边界见[覆盖矩阵](../testing/conversation-session-e2e-coverage-matrix.md)。

## UI 合并规则

- 合并仅作用于 `source === "zcodeagentmcp"` 的本地 MCP 行。
- 合并使用当前行的 `name`，但不得用 name 覆盖 plugin-managed 只读行。
- 插件声明身份在合并时取**合并时刻**的最新 key，不能沿用请求创建时可能为空/过期的闭包。`connect` 结果重建探测来源；`status` 只有在真实执行（`probe.executed=true`）且返回 plugin 快照时才换绑声明 key，空观察不得清空历史检测。
- 声明 key 不匹配只限制 plugin 行与 probe 元数据的展示；用户级（非 `plugin:` 前缀）快照仍按当前 workspace 投影。否则插件列表晚于请求加载或稍后刷新时，用户行的 OAuth pending 轮询会被误伤，连接返回的部分快照会把行永久停在 `connecting`。
- workspace 身份或配置重载时，`statusSnapshots`、`statusSnapshotPluginKey`、`statusSnapshotProbe` 属于同一投影，必须一起清空并作废 in-flight 请求；不能只清快照而保留旧声明身份。
- 设置页发往 `mcp/list` 的 `mcpServers` 来自当前 UI store 的 enabled ZCode Agent MCP，必须带 workspaceIdentity/workspacePath 的当前输入一起发送，不能复用其他 workspace 的缓存。
- 请求必须带 epoch 或等价版本保护，迟到的批量结果不能覆盖用户在请求期间编辑产生的 `changed`，也不能覆盖更新的手动检查结果。
- UI 仅为交互反馈写入的展示态（例如启用后立刻显示 `connecting`、禁用后显示 `disabled`）不得作废当前批量请求；只有配置、启停、workspace 身份这类会改变 agent 读取输入的操作才能推进 epoch。
- 设置页同一时间只执行一个 `mcp/list`；在飞期间的刷新合并为下一轮。队列调用必须携带 `mode`（`enqueueMcpStatusListRefresh`，`mode` 为必填参数）：已排队的 `connect` 不会被后到的自动 `status` 覆盖，自动 `status` 可被手动 `connect` 顶替，多个手动 `connect` 合并为最后一次；`status` 仍只读运行态、不拉起进程。请求仍按当前 scope 和 epoch 检查迟到结果。
- runtime `failed` 映射为 `error`。停用按设置配置优先显示；没有检测结果显示「尚未检测」，待信任由可审核声明或检测状态给出，不能从空 `statuses` 推断。
- UI 接受已有检测的完成时间与 CLI 的释放确认；自动观察没有新快照时不清除历史检测。Configured 行释放后仅把 `connected`/`connecting` 的状态点转中性，既有 `error`/`untrusted` 及本地停用优先级不变；Plugin 行是独立实现，仅 released+`connected` 转 `unknown`。UI 展示见[设置 MCP 列表](../settings-mcp-list.md)。
- status snapshot 可选携带稳定 `failureKind` 与 `serverRequestId`。`error` 继续保存原始详情，UI 不直接把它当用户主文案。
- stdio 启动失败的 `error` 合并传输错误和已脱敏、去 ANSI、限长的最近 stderr；分类和连接
  生命周期保持不变。详情 Popover 按稳定 `failureKind` 展示下一步建议，具体规则见
  [设置 MCP 列表](../settings-mcp-list.md)。不增加协议字段或第二份诊断状态。
- 可信官方 HTTP MCP 只读取响应头 `X-Request-Id`；连接、initialize、`tools/list` 的诊断可进入设置页，`tools/call` 的 request id 只进入对应工具结果。无 HTTP response 的 stdio、DNS、timeout 不伪造 id。
- ZCode envelope `3001`、`1000`，JSON-RPC `error.code=1006/3101`，HTTP 429/5xx 与其他 JSON-RPC error 分别映射为 `server_not_found`、`server_unavailable`、`not_authenticated`、`coding_plan_required`、`rate_limited`、`server_internal_error`、`protocol_error`；无法细分时使用 `connection_failed`。

## 验证

- CLI 定向回归：`mcp-protocol.test.ts` 检查请求形状、只读不连接与探测释放；`mcp-settings-workspace-switch.test.ts` 检查工作区切换、OAuth 与迟到探测。独立 lane 仍要求慢探测不阻塞插件管理，不能仅凭 CLI handler 测试证明 Host 隔离。
- 本项目实跑结果及未测项见[维护历史](../specs/zcodium/maintenance-history.md)。

## 工作区 MCP 手动信任（2026-10-23）

设置 `mode=status` 只复用当前工作区且配置匹配的设置快照或既有探测 lease；两者都未命中时返回空表，不接管共享连接、取消 OAuth 或清理其他工作区。只有 default/connect 请求可以切换设置探测的所属工作区。

本轮仅处理工作区直接 MCP（`.zcode/config.json` 和已有 `.agents/mcp.json` fallback）。
插件贡献的 MCP、用户级普通 MCP 保持现有行为。复用 Hooks 的目标 Host、workspaceIdentity、
逐条带外审核和用户域持久记录；Hook 与 MCP 的批准互不继承。

```text
工作区 MCP 当前有效配置 → 不可变声明摘要 → 设置逐行审核
Desktop / Mobile → 同一目标 Host 重读并核对摘要 → 用户域记录
会话 / 设置 / subagent / 后台 UI → MCP port 准入 → 连接池 → stdio/HTTP/SSE
新一轮连接准入遇到未信任 / 已修改 / 已撤销 → untrusted，不建立连接，普通聊天继续
```

记录绑定 workspaceIdentity + server name + 来源路径 + 有效配置。command/args/cwd/env、
URL/headers/oauth/auth、协议版本等均进入固定版本 SHA-256 摘要；enabled 与信任正交。
env、header、OAuth 的值只参与摘要，不保存进记录；审核 UI 只显示这些字段的名称，
并过滤命令中的常见密钥参数、URL query 和用户信息。UI 同时显示配置来源。
用户域 `security/workspace-mcp-trust-v1.json` 复用跨进程锁与私有原子写；项目不能指定其位置。
连接准入遇到损坏、未知版本或读取失败时默认拒绝。授权只接受当前 server name 与精确摘要，重读后不符即拒绝。

连接准入未通过时禁止 spawn、HTTP/SSE、OAuth discovery 和凭据发送。新建、冷恢复或重启会话时，外层 gate 的
连接准入会重读当前声明与授权；显式重新配置连接及连接池 lease 接入也必须经过准入。正在检查的工作区声明默认拒绝使用。连接内的工具/资源请求、状态、
工具列表与 ping 只检查 gate 已有的内存准入结果，不重复读配置或信任文件。

2026-10-26 确认接受延迟生效：撤销信任、外部修改/删除/禁用配置、授权文件损坏，不中断已批准
会话的后续调用。会话内的底层断线重连、OAuth 恢复沿用这次准入的配置与授权，不重读授权文件；
新建或重启会话时重新检查。提示可提前反映当前持久状态，但不修改运行中会话的授权。
显式断开、关闭或 workspace gate 失效仍立即禁止使用；已有连接按原生命周期释放，不回滚已提交副作用。
这里的“重启会话”指重新创建 Agent runtime/gate，切换会话页面、继续发送消息或底层自动重连均不算重启。
不增加 watcher、计时器或第二套授权缓存，复用 gate 的配置与 blocked 状态。

```text
连接准入 → 读取当前配置与授权 → 固定该连接的准入结果
会话内调用 / 列表 / 状态 / 自动重连 → 沿用本次 gate 准入
持久授权或配置改变 → 提示刷新；新建或重启会话时重新读取
```

已跳过连接不自动重放；手动信任后由用户刷新/检查或下一次会话启动触发连接。
配置变更后的声明没有匹配授权记录时必须重新审核；同名 server 不跨 workspaceIdentity 继承。旧客户端没有入口时继续拒绝。
信任只覆盖声明，不覆盖脚本、二进制、依赖包或远端服务的完整供应链。

验收：真实无害 stdio 标记与最小握手、HTTP 请求计数；首次打开/创建/恢复/刷新零未授权
副作用；授权、声明变化、撤销、跨 workspace、并发写入、损坏存储及用户/插件 MCP 兼容；
桌面和手机设置逐行信任、撤销 E2E；陈旧目标和过期摘要的单元回归。

子代理具名 MCP 引用保留父级来源，内联声明不得携带 Host 专属 source/official 字段。
已捕获的子代理工具描述不重写；其调用仍通过父 MCP gate，沿用同一连接准入结果和失效边界。

边界回归约束：

- 设置 lane 切换 workspace 时，先使旧 gate 失效，再串行释放旧连接；旧 OAuth/握手迟到后不得启动旧 workspace 的后续连接。关闭旧 gate 不关闭进程共享的 raw lease。
- 审核摘要与 Host DTO 采用相同的 stdio 命令归一化；Windows `cmd /c` 包装与 `environment -> env` 不得造成“已信任但拒绝连接”。`isolation` 按现有执行字段校验并参与摘要。
- fallback 逐条校验；无效条目保持拒绝，不拖垮其它 MCP 的列表与连接。项目配置无法读取时不提供可批准声明，用户级 MCP 的来源仍由配置装配层标明。
- `.zcode` 的 MCP map 为空时允许 `.agents/mcp.json` fallback；已有项目条目（包括无效条目）不能因校验失败而被 fallback 替换。
- 按 subscriber 清理订阅属于生命周期释放，不需要重新授权；其它 server 未信任或当前 server 已撤销均不得阻止清理。

### 会话内引导与状态语义

沿用 Hooks 的输入框权限控件旁图标弹层：首次 MCP 初始化及后续真实用户输入被消费时读取当前工作区准入，只有已启用且
尚未信任的直接 MCP 计入待审核数量；普通聊天继续。Agent 发布 `WorkspaceMcpAdmissionUpdated`，
投影到可选的 `snapshot.workspaceMcpAdmission`，Desktop continuous 与 Mobile replayable 共用
同一 Host 的事件和快照。状态包含 `pendingCount`、声明集合的 `bundleDigest` 与 `workspaceIdentity`，
不携带命令或凭据。集合摘要只用于提示去重，不能用于授予 MCP 执行权限。

```text
当前声明与授权 → MCP gate 重读 → 会话事件 / 快照 → 输入框权限旁 MCP 图标 / 点击弹层
设置逐条信任 / 撤销 → 同 workspace 活跃会话重读 ─────────────┘
```

提示刷新不再挂在每个模型步：普通 prompt、排队输入实际消费及用户 guide/steer 各刷新一次；
用户显式启动的 `workflow_launch` 也按真实输入处理；带附件时仍以原始输入来源判断。
首输入复用 MCP 初始化的读取。模型续步、工具往返、重试及 goal/后台/协调者注入不额外刷新。
外部配置编辑在下一条真实用户输入被消费后反映到提示；初始化、恢复和显式授权/撤销通知保留。
不增加 watcher、计时器或读取器重构；现有同步配置读取在这些低频边界仍保留。
提示刷新不授予或撤销现有连接的执行权限；连接准入仍是执行授权边界。

MCP 与 Hook 使用独立图标。首次待审核声明显示 Sky 色未读点，共用 `workspace-admission-unread` token（浅色 sky-500、深色 sky-400）；点击图标打开弹层并标为已读；
再次点击、点击外部或按 Escape 关闭弹层，仍保留图标。弹层显示待信任数量及原有生效说明，
提供「去审核」和「忽略」。已读/忽略只在 renderer 内按提醒类型、workspace、session 和声明摘要隔离，
同会话多 pane 共享状态；新声明或页面重载重新显示未读点，切换声明时不继承展开状态。
桌面和手机使用同一组件，支持键盘、触摸、中英文及深浅主题；不新增配置读取或授权请求。

「去审核」使用现有设置导航意图打开 MCP 分区并选择当前工作区；不自动信任或连接。
设置页首次打开和已挂载时均消费目标 scope；确认文案说明已跳过的会话工具需要在新会话加载，
设置页刷新只检查连接，不向当前会话补注入工具。
「忽略」仅在本次 renderer 生命周期隐藏当前 session + workspace + 声明集合；声明变化或
页面重载后重新提示。pending 清零时提示消失；冷恢复先清理旧运行态的提示，再以当前声明重算。
准入重读与事件发布串行，旧读取结果不能覆盖较新的授权状态；已关闭 gate 不再发布。
准入提示事件属于配置投影，不是用户活动；冷恢复及信任/撤销后的提示刷新均保留原会话活动时间和列表排序。
设置写入成功后通知同工作区活跃会话，失败只记录刷新告警，不把已成功的授权写入误报为失败。

设置行保留独立 `untrusted` 状态，显示「当前声明待信任」及警示状态点，不使用
`status_unavailable` 或旧的「显式连接」错误文案。缺少 `workspaceTrust` 时仍说明未授权，
但信任按钮保持禁用；只有 Host 提供当前可审核声明后才允许提交。未知连接状态仍用 `unknown`。

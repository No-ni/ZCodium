# ZCodium 维护状态

这里看当前基线与未完成事项；[验收场景](acceptance.md)定义完成标准，[维护历史](maintenance-history.md)记录已经做过的验证、同步和装机。

## 基线与归档

- 本地 `main` 基于官方 `v4.0.0`（`a4b444514`），从本机项目根目录检出和维护。`.worktree/zcodium-v4` 仅留作过渡工作树快照。GitHub 的公开维护线为受保护的 main；本地独有的开发指令历史不公开。
- 原维护线保留为 `codex/legacy-v3.18.2`；源码、文档和原有本地差异归档在 `.worktree/legacy-3.18.2/source/`，仅供本机参考，不是新版依赖。已安装应用的数据接续尚未决定。

## 未完成事项

| 范围 | 仍需做什么 |
| --- | --- |
| 发行 | GitHub `main` 是唯一受保护默认分支，`4.1.2` 两端安装包和更新清单已撤下；已发布正式版为 `4.1.4`，2026-12-01 只发布 Windows x64；macOS arm64 因 GitHub 托管 runner 长期无法分配而暂缓，待机器恢复后单独发布，4.1.3 的 macOS 用户暂不会收到 4.1.4 应用内更新。Windows 覆盖安装与受管清理沿用同日候选包的真机证据，新包未重新安装。见[4.1.4 发布记录](maintenance-history.md#2026-12-01-zcodium-414-windows-发布)与[规则收敛记录](maintenance-history.md#2026-12-01-windows-覆盖升级规则收敛)。上游为 `v4.0.0`。正式包采用无需发行者证书的下载式交付。许可材料和 CI 证据以[维护历史](maintenance-history.md)为准，操作见[发行手册](upstream-and-release.md)。 |
| 模型请求策略 | 2026-11-29 安装版含渠道续接开关；源码中 Responses 已统一缺省关闭，并保留会话级无状态兜底；CLI 定向验证已通过，尚未安装。仍待验收桌面/手机（含设置默认值、保存重开、记录栏与连接切换）、真机冷恢复及修复后的真实中转请求；见[默认值调整记录](maintenance-history.md#2026-11-30-responses-续接统一缺省关闭)。 |
| 模型生成流式化 | 源码的各生成入口已禁止非流式回退，本地模拟出站和 Runtime 回归见[验证记录](maintenance-history.md#2026-11-30-模型生成请求统一流式)。真实 Provider 及桌面／手机验收仍待 `ZC4-STREAM-01`。 |
| 桌面覆盖安装 | Windows 强退确认与落盘比对、正式 arm64 DMG 独立安装器及镜像门禁已接入源码。Windows 清单生成、缺清单保留和备份非阻断已在 CI Windows 包真机验证：无清单覆盖保留旧文件并安装，合成清单覆盖移除受管旧文件、保留未知文件，备份成功后清理，启动冒烟通过。首次 4.1.3→4.1.4 残留按已确认边界处理；真正 4.1.3 包、4.1.4→4.1.5 跨版本、文件锁和 Apple Silicon 下载隔离/替换/失败恢复仍待 [验收](acceptance.md) 的 ZC4-INSTALL-01/02。见[规则收敛记录](maintenance-history.md#2026-12-01-windows-覆盖升级规则收敛)。 |
| GitHub 应用内更新 | 客户端与清单生成已接入；不由应用安装；目标平台用例仍待真实 Release 链路复验。`ZC4-GH-01` 的两版实际升级及现网下载链由维护者安排后续验证。 |
| 工程检查 | 2026-12-03 全仓 `pnpm typecheck` / `lint` / `architecture:check --changed` / `db:schema:check` 均通过（脚本内部裸 `pnpm` 需工作树内 shim，见[当日记录](maintenance-history.md#2026-12-03-侧栏未读右键悬停手动排序--图片策略全网--空响应规则-b)）。CLI 跨包套件跑前必须重建 `@zcode/core` / `@zcode/adapters` dist，否则 bootstrap 跑在旧代码上；core 与 bootstrap 套件在本机均有大量既有失败，已用 HEAD 基线逐条对照证明非本轮回归，**不记作通过**。Windows 压缩恢复仍有 8 项已知失败。见 [4.1.2 候选复核](maintenance-history.md#2026-11-30-zcodium-412-候选复核)。 |
| 桌面与网络 | 仍需验收桌面冷启动、品牌、设置、离线用量、数据落点、全进程出网和自有更新的完整重定向链。新首启引导已在源码实现，Windows/macOS 冷启动与配置往返仍待 [ZC4-BOOT-01](acceptance.md) 实机验收，见[验证记录](maintenance-history.md#2026-12-01-桌面首启与模型配置引导)。「关于」正文图标已在隔离 Electron 覆盖开发和打包资源布局替身；仍待完整菜单与实装包复验。隔离浏览器、包体和定向拦截证据不能替代真机。 |
| 官方只读资源 | 预装工具只读状态、点按下载和官方内置插件图标已接回源码。上一版 Windows x64 发行包已验证进程启动、五个目标状态及官方 CDN 的 QPDF 安装。新默认值已做隔离进程验证，尚未打包；新版发行包与完整菜单／图标等验收见 [ZC4-ASSET-01](acceptance.md)。 |
| 官方插件市场 | 源码已恢复公开目录刷新和按需 ZIP 安装。仍需按 [ZC4-MARKET-01](acceptance.md) 做桌面页面、断网回退与显式更新验收；现网目录检查不代表生产插件已安装。 |
| 数据路径验收 | `ZC4-STORAGE-01` 的共用 runner 和 `CDD01` 夹具已对齐 `.zcodium`，仍待真实 Electron 冷重启与 Windows 覆盖安装；已有活跃路径门禁和隔离数据根验证，未逐案 Electron 回放；外部远端和历史兼容用例按目标版本另验，见[全面复核记录](maintenance-history.md#2026-11-28-本机数据路径全面复核)。默认 CLI 会话库随新数据根切换但不复制，接续策略待另行确认，不能由显式固定 CLI 库的 `CDD01` 代替验收。 |
| 模型与提示词 | 仍需核验渠道编辑保存、切换、真实应用中的模型请求与辅助生成、最终组装的提示词。辅助模型拆分及首轮标题时序已完成定向回归；桌面设置交互、标题 Electron 受控回放、远端工作区、手机及真实 Provider 尚未验收，见 `ZC4-SUM-01`、`ZC4-SUM-03`。 |
| OpenAI 模板与 GPT 兜底 | 2026-12-03 起 OpenAI 模板不再预置模型，新建实例需手动获取；存量个人配置 `v1 → 2` 迁移保留原 13 个成员。现代 GPT（4o/4.1/5+，排除 image/audio/realtime/tts/transcribe/oss）由通用规则兜底文本、图片和 `low..max`，已知 GPT 规则继续覆盖；GPT 智能容量硬压 272,000。配置、迁移、容量及 CLI/桌面定向测试通过；真实 Electron 获取模型、实际升级、旧 Host provisioning 和真实 Provider 未验。见[维护历史](maintenance-history.md#2026-12-03-openai-模板与-gpt-兜底定制)。 |
| 自定义渠道思考字段 | 2026-12-04 起思考映射按协议与渠道身份分层：`protocolRules` 只按 API type 提供标准字段，自定义渠道不再继承按模型名维护的厂商私有字段；官方端点与未改端点的模板实例保持原合同，个人显式 Map 优先。协议层与渠道判定单测通过，I14/I15/I65 的 E2E 断言和夹具已更新；Electron、真实第三方网关与手机远控未验。见[维护历史](maintenance-history.md#2026-12-04-自定义渠道只发送协议标准思考字段)。 |
| 会话请求记录 | 4.1.4 方案已落地：实时在途、限量顶部入场、默认隐藏辅助请求，Fork 不继承。CLI 和隔离 Chromium 有[提交前定向证据](maintenance-history.md#2026-11-30-请求记录提交前复核)；桌面、手机远控与真实 Provider 仍待 [ZC4-REQUESTS-01／02](acceptance.md) 完整验收。缓存率不回填或从会话汇总反推。 |
| 图片处理 | 句柄工厂统一投影，已结算标记绑定实际出站消息。CLI 定向回归覆盖子代理实际请求体、嵌套新输入、闲时换票和 40 MiB 兜底。工作流 facade 的出站、桌面设置、手机恢复和真实 Provider 待验。无活动会话的独立 workspace app 仅有能力和 40 MiB 兜底。见[图片请求策略](image-request-policy.md)与 `ZC4-IMAGE-01`。 |
| 模型空响应 | Core 和 adapter 共用异常终止及原始输出上限分类。CLI 定向回归覆盖大小写和空格变体、计费空流重发成功、思考尾段恢复及续写。桌面 I73 家族扩展、手机快照恢复和真实 Provider 待验。见 `ZC4-EMPTY-01`。 |
| 侧栏未读与任务行操作条 | 内容区确认点击或用户主动滚动按当前 pane 地址触发共享 CAS，被动切回与程序化滚动保留未读。TSL44 和 TSL46 已更新夹具候选，MRO03 已同步主动点击与被动恢复断言。Electron、实际触摸、手机与 SSH/WSL 交叉及 Esc 回焦待验。见 `ZC4-UNREAD-01`、`ZC4-ROW-01` 和[外审后验证记录](maintenance-history.md#外审优化复核)。 |
| 任务手动排序 | 2026-12-03 组织类区域（项目内/未归类任务区/全局置顶区）落地单节点 + 锚点手动排序：Host `tasks.sort_order` 唯一写者、启动幂等播种、新任务与移入/新置顶落区域顶部、事务内复检过期拒绝；UI 组织视图改按 `sortOrder` 升序并取消 running-first，任务行成为区内放置目标。列已存在，无新增 migration，schema 契约检查通过。**同日复核修正**：① `moveTask` 原先无条件落顶，拖到自己项目标题/同项目重试会改顺序，改为仅 `project_id` 真实变化才落顶，UI 自拖也消费事件不再冒泡；② 取消归档原先只改 `archived`，与归档期间新建任务重号导致并列行随时间互换，改为 1→0 时重新落区域顶部；③ 同节点提交原先误报 `stale-anchor`，改为无操作；④ 跨 Host 置顶区原先直接比数值导致各 Host `0..n-1` 交错，改为先按 Host 分区；⑤ legacy 单根只读项目行仍注册拖放导致必然失败，改为在唯一注入点按 `tree.legacySingleRoot` 禁用；⑥ `ensure/place` 公开导出补自持写事务；⑦ `zcodeTaskMetaSchema` 补可选 `sortOrder`，避免按 schema 解析帧时静默 strip。**已知限制（登记不改，需产品决定）**：分屏组内会话复用既有「拖到工作台」门控不可拖故无法排序；冷开旧 workspace 的历史任务首次入库按 `min-1` 落顶而非按时间追加；未升级远端 Host 无能力位探测，提交失败安全但会弹提示。见[分组视图与排序](../../ui/task-grouped-view.md)「已知限制」。**Electron 未跑**：TSL45（未归类区代表）为 pending 候选；项目内/置顶区代表、跨设备一致、并发过期拒绝、移入与新置顶落顶部、取消归档重号、跨 Host 分区仍未落用例，见 `ZC4-ORDER-01`。 |
| 手机远控与 AstrBot | 手机远控已纳入基线升级回归；[覆盖矩阵](../../testing/zcodium-mobile-remote-control-coverage.md)标明仍待 Electron、实际 SSH/WSL 与手机联动、独立 HTTPS 和安装包验收。不用回环替代实机或真实 AstrBot 验证。 |

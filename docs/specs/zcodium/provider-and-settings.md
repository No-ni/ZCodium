# 模型渠道与设置实现

产品行为见[定制总表](product-boundaries.md)；按[验收场景](acceptance.md)中的 `ZC4-PROVIDER-01`、`ZC4-COMPRESS-01`、`ZC4-RESPONSES-01`、`ZC4-UI-02` 与 `ZC4-USAGE-01` 核验。

## 桌面首次进入

桌面正常冷启动和重开时，进入已有或默认工作区，不再因无模型或未选择官方运行域进入 API Key 页，也不自动打开职业／使用模式问卷。设置手动引导及迁移入口保留。凭据恢复、已有工作区恢复流程、Web（含手机远控）及远端工作区原有模型设置语义不变。

仅在桌面本地新对话确认没有可用模型时，将既有缺模型横幅显示为非阻塞的「配置模型，开始对话」提示，唯一操作为进入已有模型渠道设置。尚在加载、读取失败或已有可用模型时不展示此配置提示。不增加首启或跳过标记、不代选官方渠道、不改既有渠道、密钥或默认模型。草稿可编辑；原发送门禁仍拒绝提交，不自动发出或排队。正常保存可用模型后，由模型选择服务发布更新，提示随之消失，返回后保留原草稿。

~~~text
桌面启动 → 既有工作区恢复（无项目则使用默认工作区）→ 本地新对话
模型选择服务 → 草稿 readiness → 确认缺模型 → 提示 → 模型渠道设置
                                 有可用模型 ← 保存后的既有配置更新
                                 加载失败／未完成 → 不显示缺模型提示
~~~

验收见 [ZC4-BOOT-01](acceptance.md) 和 [AUTH-02](../../testing/desktop-auth-config-e2e-cases.md#auth-02-provider-readiness-门禁与恢复)。

## 模型目录与智能配置

- 自定义 API 渠道保存后，允许手动拉取模型目录。Renderer 先完成同一张渠道卡的草稿保存，再通过该设备 `provider-settings` RPC 读取保存后的 base URL、协议和鉴权；Host 不直接信任 Renderer 提供的端点或 Key。网络只访问显式配置的 Provider，禁止重定向及官方服务回退。OpenAI 兼容与 Anthropic 分别按适用模型目录路径与鉴权头发送；候选限量去重。没有目录能力、网络失败或响应为空时保留手动添加。
- 拉取结果只作为候选，已有模型不覆盖。用户勾选确认才通过既有 `addPersonalModel` 写入；失败项可重试，切换渠道后不应用旧结果。目录明确给出的有效上下文/输出数字可补充模型参数，不凭模型名猜数字。未提供则沿用规则。
- 智能容量上限在 Provider 规则解析层生效，具体阈值以[定制总表](product-boundaries.md)为准。预览与执行 Registry 共用规则，保留输出参数映射，不改原始目录或批量重写已保存的配置。
- OpenAI 模板不预置模型成员。新建实例从空模型列表开始，保存连接信息后由用户手动获取模型；升级前的存量实例通过个人配置 `schemaVersion 1 → 2` 一次性迁移，把原 13 个模板成员按原有效顺序并入个人成员并保留启停，其他字段不重写。迁移只处理 `templateId=openai` 的个人实例。
- GPT 家族的智能容量使用 `272,000` 硬上限，即使模型目录明确返回更大上下文也按 272K 显示和执行；关闭智能配置后的完整手动值不在裁剪范围内。其他模型继续使用原有 `≥ 1,000,000 → 400,000` 规则。
- 未适配的现代 GPT（4o/4.1/5+，排除 image/audio/realtime/tts/transcribe/oss）由通用 `modelRules` 兜底：默认文本与图片、思考档位 `low/medium/high/xhigh/max`，不声明 PDF、视频、音频和结构化输出。已知 GPT 的精确规则在兜底之后叠加，继续覆盖上下文、能力和档位；OpenAI Chat Completions 只发送 `reasoning_effort`，Responses 继续发送 `reasoning.effort`。
- 思考参数映射按协议与渠道身份分层。`protocolRules` 只按 API type 提供标准兜底：Chat Completions 用 `reasoning_effort`、Responses 用 `reasoning.effort`、Anthropic Messages 用 `thinking`/`output_config`；关闭档位省略思考字段，不发送 `none` 或私有开关。按模型名维护的 `modelApiRules` 厂商字段（如 `thinking`、`enable_thinking`、`reasoning` 对象）只在渠道端点仍命中内置 Provider 或内置模板时生效。自建 Base URL、代理、或已修改模板端点的实例视为自定义渠道，跳过这些厂商字段，只保留协议标准层、模型能力事实和个人显式 Map。
- `templateModelRules` 只在该 Provider 的 `api.type + baseUrl` 仍与 `templateId` 对应模板一致时生效；端点已改的实例按自定义渠道处理。旧动态 Release 缺少 `protocolRules` 时保留原模型级规则，避免降级后丢失思考字段。

```mermaid
sequenceDiagram
  participant C as 渠道卡与目录弹窗
  participant H as 本机 Provider Settings Host
  participant P as 显式配置的 Provider
  C->>H: flush 已有渠道草稿
  C->>H: listProviderModels(providerId)
  H->>H: 等待渠道写入，读取同一 Provider 的最新配置
  H->>P: 只读模型目录请求
  P-->>H: 候选模型与可用元数据
  H-->>C: 净化后的候选，未写入
  C->>H: 确认后 addPersonalModel
  H->>H: 既有 Registry 解析与发布
```

## 渠道请求压缩

沿用 `ProviderDraftValues` 草稿及持久化 revision。配置和 Registry 快照持有可选 `requestCompression`，不从模型选项或账号推断。序列化、压缩与回退见[传输契约](../../../apps/zcode-cli/packages/adapters/src/model/request-compression/CONTRACT.md)。

自动模式对 `https://www.didudidu.asia/v1` 和 `https://154.219.111.56/v1` 匹配才使用 Zstd；识别只在已配置的 HTTPS Base URL 上发生，允许末尾斜杠，不探测、不换地址。显式关闭、Brotli、Gzip、Zstd 优先，已有显式配置不重写。Zstd 415 才按同一正文不压缩重发一次，成功才在执行器中按渠道、地址和协议记忆。

## 模型生成请求只走流式

桌面、手机远控和 CLI 的模型生成都通过 `Model.streamText` 出站，包括主对话、子代理、上下文压缩、标题及记忆总结、语义召回、目标完成校验、WebFetch 提取、Git 提交说明、手机输入预测和 MCP App 采样。打开或关闭提前工具执行不改变 Provider 请求模式。模型列表等非生成接口不受影响。

```text
Runtime 绑定模型与调用上下文 → Adapter 发流式请求并消费 Provider 事件
  ├─ 主对话 / 子代理 → 既有桌面 continuous 与手机 replayable 投影
  └─ 辅助调用 → 完整结束并通过既有校验 → 原调用方应用一次结果
       断流 / 取消 / 缺少有效结束事件 → 原有失败或取消路径，不应用部分结果
```

Adapter 是请求模式与原生结构化输出的边界；使用 schema 的调用在流结束后取完整对象。业务 Runtime 保留原有状态所有权、取消、归因和重试预算。服务商不支持流式时不改用非流式请求；已有重试仍使用流式；压缩保留 adapter 的原提交边界和 Runtime 既有外层重试预算，不增加一次传输补发。压缩最终失败不替换历史。渠道与模型选择、客户端协议、快照和重放语义均不变。验收见 [ZC4-STREAM-01](acceptance.md)。

## 缓存与 Responses 续接

- Chat Completions、Responses 在最终 JSON 装配时默认带 `prompt_cache_key`，不区分兼容渠道。键按可信会话与渠道作用域派生，不发送原始会话标识；一个逻辑请求的重发同键。Messages 走原生 `cache_control`，不发 OpenAI 字段；不做命中判断或展示。
- 渠道选 Responses 时显示「保存响应以续接」开关，不再要求官方 Base URL。无论模板或 Base URL，新建及既有未保存此字段的渠道都默认关闭；桌面草稿、脏检查和 CLI 出站一致，仅显式保存为开启时启用。保留已保存的开启或关闭，不批量迁移旧配置，保存无关字段也不补写缺省值。开启后请求携带 store，只有取得有效 ID 才增量续接；非 Responses 协议、Chat 和后台辅助调用不建立续接链。关闭时保留加密推理回放。开关只改变本机请求策略，渠道方是否接受 store 与响应 ID 由其决定。
- 主会话 Runtime 独占一个内存续接锚点，不迁移、不落盘。只在成功的普通模型步拿到有效响应 ID 后准备锚点；确认同一绑定、已提交的对应 assistant 和前缀仍一致时，才把新消息（含工具结果）发给该 ID。冷恢复、前缀编辑/压缩、切换渠道模型或凭据、缺失 ID、失败/取消不复用不安全的锚点。只在 HTTP 400/404 或 SSE 明确拒绝上一个响应 ID、且尚无正文、推理或工具等输出时允许完整上下文重试一次；已收到可能产生输出的帧、已取消或遇到模糊错误时不重放。普通响应 ID 失效仍可在重建成功后重新续接。
- 若带 `previous_response_id` 的请求在 HTTP 400/404 或 SSE 明确返回 `session_cannot_continue`，Runtime 清锚点并为当前会话记下无状态标记；尚未收到可能产生输出的帧时，用完整上下文和 `store: false` 最多补发一次，已有输出时只记标记、不重放。补发使用本次请求的原渠道绑定；只要渠道仍开启续接，补发和之后会话级无状态的 Responses 请求仍拒绝 HTTP 重定向。标记不影响其他会话、fork 或渠道设置。
- 标记只作用于本会话后续的 Responses 模型步（不发响应 ID、`store: false`）。切到 Chat Completions 或 Messages 时，继续用其原生正文、工具消息和缓存策略，不注入 Responses 字段，也不清除标记；切回 Responses 仍无状态。重开会话、供应商后端升级、渠道地址或凭据更新、切换模型、重拨渠道开关均不自动解除。后端升级不是客户端可验证的恢复信号；当前若要试用恢复后的能力，另开会话或 fork，且渠道须允许续接，从全量首包建立新链。

~~~text
桌面 continuous / 手机 replayable → 同一主会话 Runtime → 校验已提交的历史前缀及锚点
  → 全量（建立链）或增量（带 previous_response_id）→ 本次图片预算 → Adapter → Provider
  → 成功且有有效 ID：为下一请求记锚点；普通 ID 拒绝：清锚点，允许全量重建链
  → session_cannot_continue：当前会话记无状态标记 → 满足安全条件才全量无状态补发一次
  → 冷恢复：读出会话标记 → 不建立远端续接链
~~~

## 偏好菜单与本机用量

工作区与设置使用同一紧凑「偏好设置」底栏，保留滑杆图标。工作区和设置都通过已有设置导航进入本机统计；从设置打开统计时留在设置，返回回到工作区。Host 调用 v4 `getAppUsageStats` 读取 Agent 已有记录，不查询官方套餐或余额。

模型和设置布局不挂载官方账号/订阅面板。按总表隐藏的设置项也从搜索、历史入口和直达导航排除；不删除历史数据与通用协议。

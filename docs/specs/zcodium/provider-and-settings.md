# 模型渠道与设置实现

产品行为见[定制总表](product-boundaries.md)；按[验收场景](acceptance.md)中的 `ZC4-PROVIDER-01`、`ZC4-COMPRESS-01`、`ZC4-RESPONSES-01`、`ZC4-UI-02` 与 `ZC4-USAGE-01` 核验。

## 模型目录与智能配置

- 自定义 API 渠道保存后，允许手动拉取模型目录。Renderer 先完成同一张渠道卡的草稿保存，再通过该设备 `provider-settings` RPC 读取保存后的 base URL、协议和鉴权；Host 不直接信任 Renderer 提供的端点或 Key。网络只访问显式配置的 Provider，禁止重定向及官方服务回退。OpenAI 兼容与 Anthropic 分别按适用模型目录路径与鉴权头发送；候选限量去重。没有目录能力、网络失败或响应为空时保留手动添加。
- 拉取结果只作为候选，已有模型不覆盖。用户勾选确认才通过既有 `addPersonalModel` 写入；失败项可重试，切换渠道后不应用旧结果。目录明确给出的有效上下文/输出数字可补充模型参数，不凭模型名猜数字。未提供则沿用规则。
- 智能容量上限在 Provider 规则解析层生效，具体阈值以[定制总表](product-boundaries.md)为准。预览与执行 Registry 共用规则，保留输出参数映射，不改原始目录或批量重写已保存的配置。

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

## 缓存与 Responses 续接

- Chat Completions、Responses 在最终 JSON 装配时默认带 `prompt_cache_key`，不区分兼容渠道。键按可信会话与渠道作用域派生，不发送原始会话标识；一个逻辑请求的重发同键。Messages 走原生 `cache_control`，不发 OpenAI 字段；不做命中判断或展示。
- 官方 OpenAI 的 HTTPS API Base URL 选 Responses 时，渠道默认允许服务端保存响应并续接（渠道设置可关闭）；非官方 Base URL、Chat 和后台辅助调用不建立续接链。自定义渠道仍无状态，保留加密推理回放。
- 主会话 Runtime 独占一个内存续接锚点，不迁移、不落盘。只在成功的普通模型步拿到有效官方响应 ID 后准备锚点；确认同一绑定、已提交的对应 assistant 和前缀仍一致时，才把新消息（含工具结果）发给该 ID。冷恢复、前缀编辑/压缩、切换渠道模型或凭据、缺失 ID、失败/取消不复用不安全的锚点。只在 HTTP 400/404 或 SSE 明确拒绝上一个响应 ID、且尚无正文、推理或工具等输出时允许完整上下文重试一次；已收到可能产生输出的帧、已取消或遇到模糊错误时不重放。

~~~text
桌面 continuous / 手机 replayable → 同一主会话 Runtime → 校验已提交的历史前缀及锚点
  → 全量（建立链）或增量（带 previous_response_id）→ 本次图片预算 → Adapter → Provider
  → 成功且有有效 ID：为下一请求记锚点；明确拒绝 ID：清锚点并全量尝试一次
~~~

## 偏好菜单与本机用量

工作区与设置使用同一紧凑「偏好设置」底栏，保留滑杆图标。工作区和设置都通过已有设置导航进入本机统计；从设置打开统计时留在设置，返回回到工作区。Host 调用 v4 `getAppUsageStats` 读取 Agent 已有记录，不查询官方套餐或余额。

模型和设置布局不挂载官方账号/订阅面板。按总表隐藏的设置项也从搜索、历史入口和直达导航排除；不删除历史数据与通用协议。

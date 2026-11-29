# OpenAI Responses 续接锚点

当前主会话 Runtime 是唯一内存所有者；辅助请求、桌面和手机 UI 都不持有锚点。只在同一绑定、完整前缀及对应 assistant 仍可验证时续接。取走旧锚点后执行模型步，只有成功且响应 ID 有效才发布新锚点；迟到请求不能覆写新的状态。该投影在图片预检前发生，不持久化、导出或迁移。

协议、回退及验收见 [渠道配置](../../../../../../../docs/specs/zcodium/provider-and-settings.md#缓存与-responses-续接)。

# 请求记录跨进程契约

`contract.ts` 是 renderer 可访问的只读 DTO；`node.ts` 是 CLI/Host 共用的异步文件格式边界，不向 renderer 暴露文件目录。拥有终态 attempt 的 CLI 唯一负责写入，新字段为兼容旧行的可选值；`cacheHitRate` 是由 CLI 计算的无量纲比例（例如 `0.667`，范围 `0`–`1`），未知时省略，零不是缺失，Host 可仅按精确渠道 ID 补展示名且不改盘。界面和归属见[会话请求记录](../../../../docs/specs/zcodium/model-request-records.md)。

在途 DTO 为单独的只读投影，不落盘。Host 最近窗读者按文件追加增量维护有界终态窗口／用途汇总，历史游标显式读取；版本不变无需回传列表。

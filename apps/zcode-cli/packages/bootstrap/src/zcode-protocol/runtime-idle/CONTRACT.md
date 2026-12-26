# 本机物理 CLI 空闲策略接缝

协议、时序和恢复以[共享 CLI](../../../../../../../docs/shared-task-cli.md#进程空闲回收与安全封板)为准。

- `module.ts` 只持有连续空闲窗和封板；server 提供同步阻塞事实，仍决定业务准入。
- `refresh()` 是候选维护，不是安全裁决：`readBlockers()` 抛错时清空候选并保留进程（fail-closed），不得从 server request finally 或反向请求收口逃逸；`prepare()` 读取失败仍报错，不能按未知事实返回 `safe:true`。
- Host 同域的 `runtimeIdlePolicy.ts` 只解释观察请求、退避与结果；ProcessManager 保留探测身份、绑定及旧树清理。两端只通过既有 `runtime/prepareShutdown` 交互。

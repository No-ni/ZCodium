# web-remote-control

手机远控 admission、设备列表、transport 与只读页面。

入口通过 auth/HTTP/location/storage 端口操作外部状态；契约的设备分组与缓存展示类型不依赖实现。entry 的 AbortSignal 控制本次导航；transport 的 socket/generation 控制连接；挂起与原 socket 探测期间，只有当前有效配对 socket 的 raw 帧进入 adapter 并只放行其 ACK，普通 app data 与新发送仍需 paired。只提取帧解析与独立请求关联，不创建第二份恢复 owner。Main/Host/CLI 继续拥有业务状态，手机仍为 replayable。

bootstrap 请求只读取响应。version guard 校验当前请求代际与版本后，同步通过 `onAccepted` 提交查看 epoch 等接受副作用；失效、释放或版本不匹配的回包不得产生该副作用。

自托管/LAN 扫码入口的 exchange 请求复用 adapter 的 `withWebRemoteControlHttpSignal` 合并取消与 15 秒期限，不直接调用 `AbortSignal.any/timeout`；exchange 成功前保留 URL fragment 中的一次性授权，失败页重试或重载仍能携带该授权，成功换取页面会话后才清除。缺少或形状非法的授权不发起请求。桌面续签保持 SID 不变，同一标签页重新扫码可能只改 fragment；入口监听 `hashchange`，出现新的 `#pair` 时整页重载后重新 exchange。exchange 401 属于配对授权失效，显示二维码已使用/过期文案；页面会话失效才使用 session-expired。

失效通知按 bridge identity 幂等消费，raw adapter 的首次 degraded 转换是唯一恢复入口。
恢复中的已选任务不因 bootstrap 工作区候选缺席而丢失；缺席目标沿既有 Host 任务导航核验，
明确离线的候选保留断线语义，无 taskId 的草稿不进入任务导航。不得缓存旧 remoteSessionId。
上述恢复规则要求显式提供 preferredWorkspaceKey；冷启动与整页刷新复用初始选择器，旧导航
缺席或离线时优先选择可 bridge 的 workspace，不对缺席目标发起 Host 任务导航。

每个 bridge 的 RPC client 受 acknowledged adapter 的生命周期信号约束。degraded/dispose
终结在途及尚未初始化的调用，迟到回包无效；同 bridge 的挂起、短断线和 replay 不撤销信号。
未提交草稿由既有 Composer 失败处理恢复，已登记命令继续由 query/snapshot 对账。

完整语义见 [Relay V2 spec](../../../../docs/web-remote-control/relay-v2-pairing.md)。

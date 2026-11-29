# 远控与 AstrBot 接入边界

本页定义应用、中继与机器人之间的接口和所有权。部署步骤见[自托管部署](self-hosted-setup.md)，验收见[验收场景](acceptance.md)的 `ZC4-RC-01`、`ZC4-RC-02`、`ZC4-RC-03`、`ZC4-BOT-01`。

## 手机远控

复用 v4 手机界面与现有 Host attachment。Desktop Main 只配对和转发，relay 不持有业务状态。恢复只认同一 attachment、完整 workspace identity 与当前 generation；桌面 continuous 和手机 replayable 链路仍独立，见[运行时边界](../../agents/runtime-boundaries.md)。

Desktop Main 的远控 manager 是窗口连接、配对和 attachment 生命周期的唯一所有者。首次打开弹窗默认启动 LAN；用户可切换到自托管中继并显式连接。应用新的连接方式时旧 QR、授权、手机连接和 attachment 先撤销，再启动新连接；迟到结果不得复活旧连接；并发切换必须等待同窗口旧连接和监听的清理屏障，其他窗口不受影响。传输终态失败保留错误状态，但不会保留已无效的二维码或 LAN 监听。退出窗口/停止关闭本地监听，冷启动不自动打开远控。Renderer 只保存表单草稿；界面输入的设备密钥仅用于本次连接，不落盘，不从状态回传，也不进入 QR、Host 或日志。

LAN 使用同一 v4 页面和配对协议：桌面在选中的私有 IPv4 地址上分配端口，校验 Host、Origin 和对端同子网，不监听通配地址。只发布随桌面构建的手机前端，访问权限由一次性扫码授权和页内会话控制；局域网 HTTP 不加密，只用于可信网络。需加密或跨网时使用自托管 HTTPS 中继；不回退官方服务或切换为 LAN。没有私有网卡或缺少前端资源时不启动监听。

自托管中继为单操作员、同源部署。弹窗显式输入必须为完整的一对地址和密钥；两项均未填写时才使用 Main 启动时捕获的旧配置，开发版保留整对 dotenv 回退。不同来源不拼接。校验失败只回传缺项或格式错误，不联网。自托管中继只绑定回环，由外部 HTTPS 代理提供入口。两种连接均不另建 Agent/Host，不改变桌面 continuous 与手机 replayable。

```mermaid
sequenceDiagram
  participant D as Desktop Main
  participant R as LAN 监听或自托管中继
  participant P as 手机 v4 页面
  participant H as 既有窗口 Host
  alt 默认局域网
    D->>R: 创建私有 IPv4 监听，注入本次随机设备密钥
  else 弹窗连接中继
    D->>D: 校验整对 HTTPS 地址和设备密钥
  end
  D->>R: 设备注册和一次性 WS 票据
  D->>R: 设备 WS 验证 → 申请短期随机配对授权
  D-->>P: 二维码 fragment（不含设备 Key）
  P->>R: 同源 POST：消费授权 → SID 限定、短期页面会话
  P->>R: 页面会话 → 一次性终端 WS 票据
  P->>R: 建立终端 WS，只能接入已配对 SID
  R->>D: 只转发 v4 wire 帧，失效 socket 不再转发
  D->>H: 复用现有 replayable attachment 和恢复协议
  D->>H: 停止或切换：释放旧手机 attachment
  D->>R: 关闭 LAN 监听，或撤销外部中继配对
```

中继不持久化凭据或配对状态；重启后需要重新配对。切换配对授权后撤销上一台终端；页内会话过期即停止双向传输，不等待下一次心跳。不清理 Host 的业务状态。开启失败时提示检查同一部署的 URL 和设备密钥，不提示登录官方账号。

自托管静态页不按桌面版本切换资源包。扫码换取页面会话后仍做 bootstrap 代际校验，但不跳转到另一个 `app_version`，也不展示不存在的选设备入口。Main 重连同一个 SID 时保留已签发二维码，不自动重签或延长配对有效期；旧 SID 或旧窗口收到的异步签发结果不得影响当前窗口。

## AstrBot

AstrBot 是既有 BotsService 的适配器，不另起会话服务。绑定、项目白名单、权限、对话和任务由既有 owner 管理。桥只信任本机插件：未配置 token 时不监听，token 不落盘、不下发；多个窗口由 loopback 端口排他持有，命令只进当前持有端口的窗口 Host。Bot 禁用、没选项目或未绑定时不受理任务命令。不依赖旧归档的运行时文件。

AstrBot 的 frame `id` 只用于帧关联，业务去重使用稳定的 `commandId`。桥接只有在 Host 明确表示未入业务时才释放入站登记；业务异常（结果可能未知）不允许重新提交。长文本按 Unicode 字符边界拆成同一 stream 的多条顺序投递，仍使用原 32 帧回放窗口，不扩大回放协议。 命令去重在进程生命周期内有效，重连只能补投下行，不重新提交。进程内上限 4096 个入站 ID、64 个会话目标；达到上限时拒绝新入站，不驱逐历史去重记录。

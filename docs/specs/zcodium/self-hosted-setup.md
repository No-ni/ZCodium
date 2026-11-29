# 自托管远控与 AstrBot：部署说明

这里只放部署与配置步骤。接口和故障边界见[远控与 AstrBot 契约](remote-and-bots.md)，真机验证进度见[维护状态](maintenance.md)。

## 手机远控

### 局域网直连

在电脑打开「手机远控」，手机连接同一个可信局域网后扫码，无需部署中继或配置环境变量。直连使用局域网 HTTP，不适用于不可信网络；加密或跨网访问请用下节的自托管 HTTPS 中继。

桌面生产构建和常规开发启动会从本仓构建同版本手机页面；只启动 Main 调试时，如缺少该资源，先运行 `corepack pnpm --filter @zcode/desktop prepare:mobile-remote-control`。

### 自托管中继

1. 用同一 v4 基线发布 `@zcode/web` 静态页面（`corepack pnpm --filter @zcode/web build` 的 `packages/web/dist`）。`/remote/v4` 和 `/remote/v4/` 应返回该站的 `index.html`；静态资源必须同源。不使用官方手机页。
2. 在自有主机上配置 `ZCODIUM_RELAY_ORIGIN` 为该站的 HTTPS origin（不带路径或尾 `/`）、`ZCODIUM_RELAY_PORT` 为本机端口（默认 `8765`）。生成至少 32 字节随机值并以 Base64URL 保存为 `ZCODIUM_RELAY_DEVICE_KEY`，仅配置在中继进程和桌面远控弹窗（或桌面启动环境），**不要放进浏览器、代理日志或仓库**。可以用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` 在自己的可信终端生成。
3. 在已准备工作区依赖的部署目录运行 `corepack pnpm exec tsx scripts/zcodium/self-hosted-relay.mts`。中继只监听 `127.0.0.1`。HTTPS 反向代理把 `/api/v1/remote/` 送到 loopback，保留 WebSocket Upgrade 和浏览器 `Origin`，不记录请求参数、正文或授权头。其他服务不得与该站共享可执行脚本、Service Worker 或登录 Cookie。局域网部署只需把同一 HTTPS 代理限制到私有网络，不开放中继端口；手机需信任该 TLS 证书。公开代理至少配置每客户端限流和连接数上限。
4. 打开桌面「手机远控」，选择「自托管中继」，填写相同的 HTTPS 站点地址和设备密钥，点击连接后扫码。不需要重启；弹窗填写的密钥不保存。二维码授权 2 分钟且只能使用一次，手机会话 2 小时且不跨页面刷新；需再次扫码时在桌面停止后重新开启。关闭远控会立即断开本地 attachment，并尽力撤销中继会话；断网期间中继端凭据自然过期。若中继重启，重新开启后扫描新码。

也可保留原来的启动配置：表单两项都留空时，才读取启动 ZCodium 时的整对变量。正式安装版不读工作区 `.env.local`；源码开发可以使用由 Git 忽略的仓库根 `.env.local`。不同来源不会拼接。

已配置但连接失败时，检查桌面与中继的 URL 和设备密钥是否一致、手机是否信任 HTTPS 证书；不切换到官方服务。

## AstrBot

- 在 ZCodium 机器人设置创建 `AstrBot`，**先明确选项目，再启用**，只启用一个 AstrBot 配置。禁用或没有明确项目时，桥接不受理命令。
- 启动桌面时设置 `ZCODIUM_ASTRBOT_TOKEN` 为独立的随机 Base64URL 值；`ZCODIUM_ASTRBOT_PORT` 默认 `8766`。不配置 token 不监听，不写 token 文件。插件连接 `ws://127.0.0.1:8766/bots/bridge/v2`，握手带 `Authorization: Bearer <token>`，按旧 v2 协议先发 `hello`。插件与 Host 必须在同一台机器；不要将端口代理到公网。多窗口由端口排他决定持有者；持有窗口关闭后需要重开窗口接管。
- 从该设置页生成绑定码，在 AstrBot 对话按正常 Bot `/bind` 流程绑定。插件需给每条平台事件一个稳定的 `commandId`；重连只带投递游标，不重新发送命令。此桥接不使用服务端官方 Webhook。

桥接外部插件不随 ZCodium 安装。旧归档文档记录过独立的 [AstrBot connector](https://github.com/axiom-desu/astrbot-zcodium-plugin)；它不是本仓代码上游。部署前确认所选插件支持手工设置 URL 和 token，不复用旧版明文运行时文件。

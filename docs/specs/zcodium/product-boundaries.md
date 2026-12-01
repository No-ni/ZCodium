# ZCodium 定制总表

这里登记 ZCodium 与官方基线的行为差异，不是功能全集；未登记的能力不等于删除。发行与同步见[手册](upstream-and-release.md)。怎么验收看[验收场景](acceptance.md)，换上游基线时按[升级定制回归](upstream-and-release.md#升级定制回归)定位重点用例，实际完成情况看[维护状态](maintenance.md)。

| 定制 | 与官方的差异 | 细节 |
| --- | --- | --- |
| 品牌与桌面安装 | 使用 ZCodium 自有 Logo（空白会话使用珊瑚单色轮廓）、名称和帮助链接；桌面「关于」显示维护者 GitHub 主页链接；「问题上报」和「给产品提需求」只打开本仓库的 GitHub Issues 列表；正式、Preview、开发身份隔离。不改第三方标识与协议字段。仅产 Windows x64 exe、macOS Apple Silicon（arm64）dmg，不捆绑 Linux 安装包或远端运行资源。Windows 和 macOS 覆盖安装均在安装器内确认强退并校验落盘程序；Windows 发行载荷必带文件所有权清单，仅按旧清单清理；旧包缺清单时保留旧文件并继续安装，备份失败不阻断，首次从 4.1.3 升级的一次性残留不迁移；正式 DMG 内提供独立可双击的安装器。 | [桌面身份定义](../../../packages/desktop/scripts/desktop-product-identity.mjs)、[帮助菜单](../../ui/workspace-header-help-menu.md)、[发行手册](upstream-and-release.md) |
| 自有版本与发行 | 应用版本独立于上游基线，正式桌面在本仓 GitHub Actions 按明确授权手动构建；Repo 推送、tag 和 PR 不触发打包，工作流不自动发布；不要求发行者签名证书或 Apple 公证。 | [发行手册](upstream-and-release.md#zcodium-版本号) |
| 数据根与旧数据 | 默认业务数据写入 `.zcodium`，不回落到官方目录。不自动迁移旧会话、配置、凭据或 Bot 绑定；保留项目级 `.zcode` 发现兼容；指向本机数据的说明和工具文案跟随自有根。Windows 旧卸载器保护同时识别当前和旧品牌的数据目录。覆盖安装前由用户另行决定如何接续真实数据。 | [网络与数据根](network-and-storage.md) |
| 隐私与官方云 | 不装配官方遥测、崩溃采集或后台采样、埋点，不自动上传数据。保留安全本地日志；OTLP 仅在显式启用并配置自建接收端时导出。不依赖官方账号、OAuth、公告、套餐额度、分享上传、MCP 凭证、同步、客户端配置、官方中继或更新源。用户配置的 Provider、Bot 和普通 MCP OAuth 不受此限制。 | [网络与数据根](network-and-storage.md) |
| 官方只读资源 | 预装工具默认从官方 CDN 后台准备，尊重已保存的自动预装开关；内置官方插件保留已打包图标，补齐已发布的官方 PNG。不恢复账号、上报或官方更新。 | [官方只读资源](network-and-storage.md#官方只读资源) |
| 官方插件市场 | 「公开」默认接 ZCode 官方目录；打开市场按现有节流刷新，离线仍读本地目录。只在明确安装或更新时获取校验 ZIP，内置插件不被同名远端条目替换，不默认添加其他市场。 | [官方插件市场](network-and-storage.md#官方插件市场) |
| 自有更新 | Windows/macOS 正式桌面默认检查 No-ni/ZCodium 的最新正式 Release，在应用内显示说明并下载符合条件的本机安装包。可沿用自动下载偏好；下载完只定位文件，用户自行打开安装。GitHub 路径不提供预览、强更或官方回退；显式自有清单保持独立。 | [网络与数据根](network-and-storage.md#自有更新) |
| 渠道请求压缩 | 默认自动，只对登记的两个自建 API Base URL 使用 Zstd；手动选项优先。Brotli 415 降为 Gzip，Zstd 415 降为不压缩，最多用同一正文重发一次。 | [渠道配置](provider-and-settings.md#渠道请求压缩) |
| 模型缓存和 Responses 续接 | Chat、Responses 默认发原生会话缓存键，Messages 默认用原生缓存标记。Responses 渠道显示「保存响应以续接」开关：所有渠道默认关闭（包括 OpenAI 模板），显式保存值优先；只有取得有效 ID 才增量续接，后台辅助调用不建立续接链。渠道返回 `session_cannot_continue` 时，仅该会话持久降级为无状态，不改渠道开关。 | [渠道配置](provider-and-settings.md#缓存与-responses-续接) |
| 模型生成只走流式 | 主对话、子代理和辅助生成统一发流式请求，不降级为非流式；辅助功能仍只提交完整结果。 | [模型与设置](provider-and-settings.md#模型生成请求只走流式) |
| 会话请求记录 | 纯图标打开单会话实时侧页，实际出站显示在途、原条目收口；最近条目顶部入场，并可查看更早历史。显示渠道、请求体、压缩、缓存与时延，默认隐藏标题和记忆请求；重发独立成行，Fork 不继承，不复用调用轨迹，只保留元数据。 | [会话请求记录](model-request-records.md) |
| Provider 模型目录 | 保存用户自定义渠道后才可手动拉取；只访问该渠道。勾选确认才添加，不覆盖已有模型，失败仍可手工添加。 | [模型与设置](provider-and-settings.md) |
| 智能配置容量 | 智能模式下，已知上下文 `≥ 1,000,000` tokens 配置为 `400,000`，已知输出上限 `> 64,000` 时限制为 `64,000`；低于阈值、未知或手动固定的值不改。 | [模型与设置](provider-and-settings.md) |
| 官方订阅与登录入口 | 桌面启动不要求 API Key 或账号，直接进入工作区；仅在缺模型的本地新对话内引导配置。职业／使用模式引导保留手动入口。模型与设置不展示官方套餐、购买、权益、额度、关联账号或登录推广。保留自带 Key、自定义渠道与本机用量。 | [模型与设置](provider-and-settings.md#桌面首次进入)、[网络边界](network-and-storage.md) |
| 隐藏设置入口 | 菜单、搜索和直达均隐藏「电脑控制」「分享管理」，保留兼容实现及历史数据，不影响手机远控。 | [模型与设置](provider-and-settings.md) |
| 偏好菜单 | 工作区和设置共用「偏好设置」底栏，不显示「连接使用」、用户 ID、套餐、奖励或登录/退出项。保留语言、主题、界面模式、桌面缩放、平台控制和手机远控。 | [入口接线](provider-and-settings.md#偏好菜单与本机用量) |
| 个人用量 | 沿用 Agent 已有记录，仅展示本机使用统计，不查联网余额或 Coding Plan Key 额度，不新增统计库。 | [入口接线](provider-and-settings.md#偏好菜单与本机用量) |
| 高级配置：图片处理 | 基础设置中的独立页面；模型请求副本默认最长边 1440 px、单张 Base64 150 KB、图片合计 2 MB / 20 张，超限每批移除 19 张旧图；默认连续 6 步无新图后停止重传旧图，不自动回填；有状态续接只计实际上传的增量图片；不改原图和模型渠道配置。 | [图片处理](image-request-policy.md) |
| 高级配置：辅助模型 | 「高级配置」中独立选择标题（会话和目标）与项目记忆提取的模型和思考档；升级后两项未设置时分别继承旧共享选项，可单独恢复默认。首条消息落库后并行生成会话标题，不等首轮结束。两类辅助任务继续流式请求，不推送中间内容，不替换聊天模型或更改审批。 | [总结模型](summary-model.md) |
| 内置提示词 | 仅定制主助手/工作流子代理、WebFetch 和 DOCX 合同文案，不改工具权限、审批、调用方提示或服务商规则。 | [提示词专题](prompt-text.md) |
| 手机远控 | 复用 v4 Host attachment；打开桌面弹窗默认同一局域网扫码，也可切换到自托管 HTTPS 中继并当场输入地址和设备密钥。LAN 仅在明确打开远控后监听私有网卡；不依赖官方服务，不改写 SSH/WSL 工作区。 | [远控契约](remote-and-bots.md)、[部署](self-hosted-setup.md) |
| AstrBot | 在 v4 机器人服务上增加本机 AstrBot 桥接；保留飞书/Lark、Telegram、微信、Webhook。 | [桥接契约](remote-and-bots.md#astrbot)、[部署](self-hosted-setup.md#astrbot) |

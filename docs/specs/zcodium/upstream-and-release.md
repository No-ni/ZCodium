# 上游同步与桌面发行手册

这里只放同步与发行操作。工作流是否已经可用先查[维护状态](maintenance.md)。

## 同步上游

1. 核对 `upstream` 与官方 tag/commit；命名冲突时核验到专用 ref。官方基线单独记在维护状态和 Release 中，不覆盖 ZCodium 发行 tag 或应用版本。
2. 从当前维护线建立同步分支，按根规则 merge 官方基线。对照[定制总表](product-boundaries.md)逐项核对合并结果，不只检查有冲突的文件；数据根相关改动按[本机数据路径核对](network-and-storage.md#本机数据路径核对)复核对应语言和路径消费者。不要整批覆盖源码，也不把旧归档当作合并输入。
3. 运行适用的类型、Lint 和架构检查，用下方索引复跑受影响的定制验收，注明已核验的比较基线。在[维护历史](maintenance-history.md)记录吸收项、剥离项、例外、未同步项和验证证据；在[维护状态](maintenance.md)更新基线和欠账。

### 升级定制回归

合并无冲突不代表行为保留。上游替换通用设置、SDK、媒体投影或更新入口时，从设置到实际出站或发布检查逐段核对。下表只定位易受整体替换影响的定制，不替代总表；预期以[定制验收场景](acceptance.md)为准。测试文件随实现迁移时同步更新这里的入口，不删掉原验收场景。

| 要保留的定制 | 合并后重点核对 | 验收与模拟入口 |
| --- | --- | --- |
| [渠道请求压缩](provider-and-settings.md#渠道请求压缩) | 渠道设置、保存和 Host 快照是否仍通到传输层；同时核对站点自动识别、显式覆盖与降级后的实际编码。 | `ZC4-COMPRESS-01` · [压缩和实际出站记录模拟](../../../apps/zcode-cli/packages/adapters/tests/request-recording.test.ts) |
| [缓存与 Responses 续接](provider-and-settings.md#缓存与-responses-续接) | 从模型绑定到最终请求体核对协议原生字段；分别回放有效 ID、缺失 ID、HTTP／SSE 拒绝及已有输出后不重放。 | `ZC4-RESPONSES-01` · [Responses 出站模拟](../../../apps/zcode-cli/packages/adapters/tests/openai-responses-encrypted-reasoning-wire.test.ts)、[Chat／Messages 缓存标记模拟](../../../apps/zcode-cli/packages/adapters/tests/request-recording.test.ts) |
| [图片请求预算](image-request-policy.md) | 对照 Chat、无状态与有状态 Responses 实际上传的内容，检查设置兼容、低于预算时的无新图淘汰、工具图统计与全量回退。 | [ZC4-IMAGE-01](acceptance.md) · [图片预算模拟](../../../apps/zcode-cli/packages/core/tests/media-budget.test.ts)、[工具图统计模拟](../../../apps/zcode-cli/packages/adapters/tests/request-recording.test.ts) |
| [会话请求记录](model-request-records.md) | 按专题规格核对界面与采集链路，尤其是首字口径、缓存率区分明确零与未上报、实际重发逐条记录，以及新旧行和会话归属的兼容；不能只确认侧栏还在。 | `ZC4-REQUESTS-01` · [记录采集和读取模拟](../../../apps/zcode-cli/packages/adapters/tests/request-recording.test.ts) |
| Responses 请求联动 | 修改压缩、续接、图片投影或记录任一环节时，必须同时复跑此项。保留 Core → 真实 SDK → 替身 transport → 落盘记录读回的整条链；只断言请求体或只构造记录行都不能替代。 | `ZC4-COMPRESS-01`、`ZC4-RESPONSES-01`、`ZC4-IMAGE-01`、`ZC4-REQUESTS-01` · [Responses 联动模拟](../../../apps/zcode-cli/packages/adapters/tests/responses-request-recording.test.ts) |
| 桌面身份与发包边界 | 正式、Preview、开发身份保持隔离；打包配置只允许 Windows NSIS exe 与 macOS dmg，明确拒绝 Linux 桌面目标。 | [身份回归](../../../packages/desktop/test/desktopProductIdentity.test.ts)、[平台目标回归](../../../packages/desktop/test/electronBuilderLinuxPackageTargets.test.ts) |
| [自有更新](network-and-storage.md#自有更新) | 分开检查 GitHub 正式版检查/下载和显式自有清单；保持资产校验、确认退出与出网边界，不恢复官方回退。 | `ZC4-GH-01`、`ZC4-NET-01` · [GitHub 发布检查模拟](../../../scripts/test/zcodium-github-release-check.test.mjs)、[Windows 主进程隔离回归](../../../scripts/test/zcodium-github-update-main.test.mjs)、[构建开关模拟](../../../scripts/test/build-time-config.test.mjs) |
| [手机远控](remote-and-bots.md#手机远控) | 无环境变量时默认 LAN、内置 Web 资源、弹窗 HTTPS 中继、旧配对撤销和同 Host 恢复。合并后执行 `corepack pnpm test:zcodium-remote-control`，再按矩阵验证桌面、手机和包体；任何失败不得当作已保留。 | `ZC4-RC-01` 至 `ZC4-RC-04` · [联动覆盖矩阵](../../testing/zcodium-mobile-remote-control-coverage.md) |

只跑 Responses 联动时，在依赖已准备的工作树根目录执行：

```powershell
corepack pnpm --dir apps/zcode-cli exec vitest run packages/adapters/tests/responses-request-recording.test.ts
```

若上游已有同类功能，先用同一用例确认边界等价，再替换自有实现；行为不同则保留定制或另行确认变更。同步记录区分模拟通过、桌面／手机或现网实测，以及未验证项；只保留源码或历史通过记录不能视为新基线通过。

## ZCodium 版本号

- ZCodium 从 `4.1.0` 独立编号。兼容修复升补丁号，兼容新功能升次版本号，不兼容变更升主版本号。合并上游不自动升号。官方基线和本项目版本分别记录。
- 根 `package.json` 持有应用版本；同步现有 npm 锁文件的根版本。正式 tag 固定为 `vX.Y.Z`，必须和应用、安装包及更新清单同号。新正式版严格高于已经发布的正式版，已公开的版本和附件不复用或替换。
- Desktop / Source Server 最低兼容版本不是发行编号：本次显式保留原门槛 `4.0.0`，不把升号当协议升级，也不据此声称做过跨版本真机兼容验证。

## GitHub 手动构建

```text
维护者明确授权发版 → 自家受保护默认分支 + 预期版本 / 完整提交 SHA → 手动运行
     → 静态工程门禁 → GitHub Windows / macOS runner 签名构建 → 核对最终文件并生成摘要
     → 为最终资产生成 GitHub 来源证明 → 等维护者核对、打 tag 并发布 Release
```

1. 仅在明确获准发版后操作。确认目标提交已存在于 `No-ni/ZCodium` 的受保护默认分支，GitHub Actions 已启用且其中包含 [Desktop Release Build](../../../.github/workflows/desktop.yml)。不合并旧维护线，不用本机产物代替公开构建。推送、PR、tag 和 Release 事件均不触发本工作流；必须由仓库所有者手动运行，输入应用版本及要构建的完整 SHA。
2. 先在 GitHub Settings 中配置 `desktop-release-windows`、`desktop-release-macos` 两个仅允许受保护默认分支的 Environment；按仓库可用能力启用审批。证书、密码只放 Environment secrets。Windows 配置 `WINDOWS_CSC_LINK`（受信代码签名 PFX 的 Base64）、`WINDOWS_CSC_KEY_PASSWORD`，以及变量 `WINDOWS_SIGNER_THUMBPRINT`。macOS 配置 `MACOS_CSC_LINK`（Developer ID Application P12 的 Base64）、`MACOS_CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`，以及变量 `APPLE_SIGNING_IDENTITY`（完整 Developer ID Application 名称）和 `APPLE_TEAM_ID`。若 Windows 证书必须走硬件或云签名，先对接可信签名服务，不能退回无签名发布。
3. 首次使用前核对 `THIRD-PARTY-NOTICES.md` 和 `third-party/inventory.json` 与公开源码及锁文件一致。在已准备好冻结依赖的授权工作区用 `node scripts/licenses.mjs notices` 刷新过期清单，另行审阅未闭合的许可记录；不为通过检查而恢复已移除的上报依赖或跳过清单门禁。确认这些前置条件就绪后，在 Actions 选 **Desktop Release Build → Run workflow**，或在明确获准后执行（在 PowerShell 中用实际值替换占位）：

   ```powershell
   gh workflow run desktop.yml --repo No-ni/ZCodium --ref <默认分支> -f version=<X.Y.Z> -f source_sha=<完整提交SHA>
   ```

4. 门禁校验版本、新旧关系、提交、锁文件和本地指令文件边界；工程检查通过才构建矩阵。锁定工具、Actions 提交和依赖；Windows 出签名 exe，macOS 出签名并公证的 DMG。工作流只上传 Actions Artifacts，另签发可公开验证的来源证明；不创建 tag，不写入或发布 GitHub Release。失败或尚未运行时不宣称包已可用。
5. 获准提交正式 Release 时，核对通过的 run 对应版本和完整提交。只使用该 run 的目标平台产物、清单和 SHA-256，用 `gh attestation verify <文件> --repo No-ni/ZCodium` 验证安装包和清单；在 Release 正文附 run 链接。tag 必须指向该构建提交，最后才公开为 Latest。来源证明可核对“这些字节由该仓库的哪个工作流构建”，不等于源码没有漏洞或已经过真机验收。
6. 按[预装工具发包检查](acceptance.md#预装工具发包检查)和目标平台验收确认候选包；签名、校验或来源证明不能替代验收。首次的两版真实升级/现网链路由维护者后续单独确认，不作为本次流程设计的已验证项。获准覆盖安装时不自动备份、迁移或清理用户数据。

macOS 的本地签名诊断工具默认检查 `/Applications/ZCodium.app` 与 `~/.zcodium/computer-use` 下的独立 Helper；可显式指定路径。Helper bundle 仍用其组件名 `ZCode Computer Use.app`。诊断不安装或迁移数据。

### 构建环境与架构

- 只构建 Windows x64（`windows-2022`）和 Apple Silicon macOS arm64（`macos-15`）。不生成 Windows arm64、Intel macOS 或 Linux 安装包。Node 和 pnpm 使用上游 `mise.toml` 锁定的版本，通过 `pnpm install --frozen-lockfile` 安装依赖。
- 上游 `v4.0.0` 的 Windows 原生工具使用 CMake 的 `Visual Studio 17 2022` 生成器。保留上游编译脚本，使用 VS 2022、MSVC v143 x64/x86、Windows SDK 10.0.26100 和支持该生成器的 CMake，不依赖会切换到 VS 2026 的 `windows-2025`。
- 打包 job 在安装依赖前执行工具链检查；macOS 直接检查主机为 arm64。若另获准在本机验证 Windows，可在隔离工作树用 `pwsh -NoProfile -File scripts/zcodium/check-windows-build-tools.ps1 -Architecture x64` 执行同一预检，再按工作流的版本、环境和步骤编译打包。预检不等于打包成功；不运行安装器，不用本机产物作为 GitHub 发布附件。
- 只手动启动获准的一次构建，失败先定位原因，不自动重试。

### 免证书试用构建

与正式版分开。确认为「发版（免证书试用）」后，仍从受保护默认分支手动运行 Desktop Release Build，输入同样的版本和 SHA，另选 `release_mode=trial`（默认 `signed`）。试用 job 不读取签名 secret；Windows 输出未签名 NSIS exe，macOS 为应用做临时（ad-hoc）签名以检查包体完整性，输出未公证 DMG。两者都不具有系统认可的发布者身份，系统可能阻止安装；不改变系统拦截或要求用户绕过。仍须复核许可证材料，按实际平台验收安装，不能用来源证明替代系统签名。

核对 `desktop-trial-*` Artifacts、SHA-256、GitHub 来源证明与 Preview 安装身份。只有另行获准才把同次构建的平台包和清单附到 **Pre-release** `trial-vX.Y.Z`，不能标为正式 Latest；试用附件形如 `ZCodium-Trial-X.Y.Z-win-x64.exe`、`ZCodium-Trial-X.Y.Z-mac-arm64.dmg`，清单增加 `"distribution": "trial"`。禁止混用正式资格、tag 或资产；两个序列各自递增。下载安装第一版试用包后，后续只在试用包内收取试用更新并定位文件，用户自己安装，不覆盖正式身份。参见[试用更新](network-and-storage.md#免证书试用更新)。

## GitHub 应用内更新资产

1. 核对应用版本、所发 tag `vX.Y.Z` 和包体来自同一构建版本；准备正式 `ZCodium-X.Y.Z-win-x64.exe` 和 `ZCodium-X.Y.Z-mac-arm64.dmg`。Windows 先完成 Authenticode 签名，再针对最终文件生成清单；不发布 Linux 包或 macOS 更新 ZIP。
2. 清单与安装包一起作为同一 Release 的附件，命名去掉安装包扩展名再加 `.update.json`。内容为 `{ "version": "X.Y.Z", "platform": "win" | "mac", "arch": "x64" | "arm64", "name": "<安装包完整文件名>", "size": <字节数>, "sha512": "<SHA-512 Base64>" }`，摘要和大小取上传的最终文件，不取未签名/公证前的中间文件。
   在工作树内为最终安装包生成清单（例中版本、路径和架构换成当次产物）：

   ```powershell
   node scripts/zcodium/create-update-manifest.mjs <最终安装包> | Set-Content -Encoding utf8 <同名.update.json>
   ```

3. 在草稿核对平台覆盖、清单和包的对应关系，通过目标平台验收后才发布为 Latest 正式 Release。Release 正文即应用内更新说明；不以草稿或预发行版完成交付，亦不重用已经公开发布的版本。

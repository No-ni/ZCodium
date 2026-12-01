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
| [桌面品牌](product-boundaries.md) | 「关于」原生窗口图标和 HTML 内图标共用已登记的本地应用 PNG；校验实际图像，不能只看标题或系统图标；两项反馈菜单都打开自家仓库的 Issues 列表，不回退到旧表单。 | `ZC4-UI-01` · [帮助菜单](../../../packages/desktop/test/e2e/feedback/help/help-menu-about.test.ts)、[隔离 Electron 图标检查](../../../scripts/test/zcodium-about-icon-smoke.test.mjs) |
| [渠道请求压缩](provider-and-settings.md#渠道请求压缩) | 渠道设置、保存和 Host 快照是否仍通到传输层；同时核对站点自动识别、显式覆盖与降级后的实际编码。 | `ZC4-COMPRESS-01` · [压缩和实际出站记录模拟](../../../apps/zcode-cli/packages/adapters/tests/request-recording.test.ts) |
| [缓存与 Responses 续接](provider-and-settings.md#缓存与-responses-续接) | 从模型绑定到最终请求体核对协议原生字段，确认续接开关只按协议显示、任何模板缺省关闭且保留显式选择；分别回放有效 ID、缺失 ID、HTTP／SSE 拒绝及已有输出后不重放。 | `ZC4-RESPONSES-01` · [Responses 出站模拟](../../../apps/zcode-cli/packages/adapters/tests/openai-responses-encrypted-reasoning-wire.test.ts)、[Chat／Messages 缓存标记模拟](../../../apps/zcode-cli/packages/adapters/tests/request-recording.test.ts) |
| [模型生成只走流式](provider-and-settings.md#模型生成请求只走流式) | 检查生成请求的实际出站标记、语义召回的原生 schema、断流和拒绝时不发非流式补包；主轮与后台辅助结果保持原投影。 | `ZC4-STREAM-01` · [出站模拟](../../../apps/zcode-cli/packages/adapters/tests/model-execution.test.ts)、[压缩流式回归](../../../apps/zcode-cli/packages/core/tests/compact-summary-model-request.test.ts) |
| [首轮会话标题时序](summary-model.md#首轮会话标题时序) | 自配渠道的标题请求不应因账号鉴权接口存在而被拖到首轮结束，也不阻塞主轮或改变出站鉴权。 | `ZC4-SUM-03` · [运行时回归](../../../apps/zcode-cli/packages/core/tests/runtime-persistence.test.ts)、[桌面受控回放](../../../packages/desktop/test/e2e/conversation-session/task-management/conversation-session-title-generation-timeout.test.ts) |
| [图片请求预算](image-request-policy.md) | 对照 Chat、无状态与有状态 Responses 实际上传的内容，检查设置兼容、低于预算时的无新图淘汰、工具图统计与全量回退。 | [ZC4-IMAGE-01](acceptance.md#zc4-image-01-图片处理) · [图片预算模拟](../../../apps/zcode-cli/packages/core/tests/media-budget.test.ts)、[工具图统计模拟](../../../apps/zcode-cli/packages/adapters/tests/request-recording.test.ts) |
| [会话请求记录](model-request-records.md) | 按专题规格核对实际出站、首字与缓存率口径、重发独立成行及会话归属；同时复查在途原条目收口、筛选与限量、首次读取失败后恢复和换连接不串页。 | `ZC4-REQUESTS-01`、`ZC4-REQUESTS-02` · [记录采集和读取模拟](../../../apps/zcode-cli/packages/adapters/tests/request-recording.test.ts)、[实时窗口浏览器候选](../../../packages/web/test/e2e/remote-control/transport/manual-review/pending/request-records-live.mjs) |
| Responses 请求联动 | 修改压缩、续接、图片投影或记录任一环节时，必须同时复跑此项。保留 Core → 真实 SDK → 替身 transport → 落盘记录读回的整条链；只断言请求体或只构造记录行都不能替代。 | `ZC4-COMPRESS-01`、`ZC4-RESPONSES-01`、`ZC4-IMAGE-01`、`ZC4-REQUESTS-01` · [Responses 联动模拟](../../../apps/zcode-cli/packages/adapters/tests/responses-request-recording.test.ts) |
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

## 推送前本地构建预检

发行候选先在获准工作树里验证，后推送和手动运行 GitHub 构建。先核对 `mise.toml` 的 Node/pnpm、冻结依赖、受影响类型/Lint/架构检查及实际 runner 的工具链；普通推送门禁和源码模拟不能替代原生打包预检。

- Windows x64：使用与 `windows-2022` 对齐的 CMake、VS 2022/v143 和 Windows SDK，运行 `pwsh -NoProfile -File ./scripts/zcodium/test-windows-installer-preflight.ps1`。与 GitHub 使用同一入口。独立测试进程移除自己的 `SeDebugPrivilege` 后才运行原生夹具，以真实 `ERROR_ACCESS_DENIED` 验证权限失败，而不是依赖管理员/runner 的默认令牌或跳过该用例；不改安装器权限或宿主设置。封装改动另按验收运行锁定版 `makensis /WX`；安装侧走项目原生进程预检，不编入旧检查，卸载侧保留上游行为。
- macOS arm64：在 Apple Silicon 上核对 macOS 15、选中的 Xcode/SDK 和 `xcrun swift --version`，复用正式封装的同一 Swift 编译入口（含链接），再跑现有 [DMG 校验模拟](acceptance.md#zc4-install-0102-隔离模拟)。二者都不能替代真实 DMG 检查。以下命令在工作树根执行，先确认 `.tmp` 不是软链接：

  ```bash
  node scripts/zcodium/macos-installer.mjs --preflight-compile
  ```
- 已明确获准本机打包时，两平台沿用下方 GitHub 同一 `prepare:desktop-runtime` → `build:no-runtime-assets` → `bundle -- --os <win|mac> --arch <x64|arm64> --skip-prepare --skip-build` 入口，按目标平台验收实际产物；Apple Silicon 复用工作流的真实 DMG 校验。只向工作树内的隔离目录写入构建和测试数据，不安装到日常系统。缺目标宿主、工具链或本机打包授权时标明未完成，先补齐条件，不用线上重跑代替。线上基础设施故障也不等同于本地验证失败或通过。

## GitHub 手动构建

```text
本地同环境预检 → 维护者明确授权构建 → 自家受保护默认分支 + 预期版本 / 完整提交 SHA → 手动运行
     → 静态工程门禁 → GitHub Windows / macOS runner 构建 → 核对最终文件并生成摘要
     → 为最终资产生成 GitHub 来源证明 → 等维护者核对、打 tag 并发布 Release
```

1. 仅在明确获准构建后操作；该授权不包含创建 tag 或发布 Release。确认目标提交已存在于 `No-ni/ZCodium` 的受保护默认分支，GitHub Actions 已启用且其中包含 [Desktop Release Build](../../../.github/workflows/desktop.yml)。不合并旧维护线，不用本机产物代替公开构建。推送、PR、tag 和 Release 事件均不触发本工作流；必须由仓库所有者手动运行，输入应用版本及要构建的完整 SHA。
2. 正式包不使用 Windows Authenticode、macOS Developer ID 或 Apple 公证，不配置签名 Environment 或凭据。Windows CI 用官方 `windows-2022` runner 对齐上游固定的 VS 2022/v143/Windows SDK 和 CMake，macOS 用官方 `macos-15` Apple Silicon runner。复用上游原生编译、封装入口与锁定 Node/pnpm；macOS 应用保留仅满足装载要求的 ad-hoc 签名，它不是发行者签名，不承诺绕过系统提示。
3. 首次使用前核对 `THIRD-PARTY-NOTICES.md` 和 `third-party/inventory.json` 与公开源码及锁文件一致。在已准备好冻结依赖的授权工作区用 `node scripts/licenses.mjs notices` 刷新过期清单，另行审阅未闭合的许可记录；不为通过检查而恢复已移除的上报依赖或跳过清单门禁。确认这些前置条件就绪后，在 Actions 选 **Desktop Release Build → Run workflow**，或在明确获准后执行（在 PowerShell 中用实际值替换占位）：

   ```powershell
   gh workflow run desktop.yml --repo No-ni/ZCodium --ref <默认分支> -f version=<X.Y.Z> -f source_sha=<完整提交SHA>
   ```

4. 门禁校验版本、新旧关系、提交、锁文件和本地指令文件边界；工程检查通过才构建矩阵。锁定工具、Actions 提交和依赖；只构建 Windows x64 EXE 和 macOS Apple Silicon（arm64）DMG。工作流只上传 Actions Artifacts，另签发可公开验证的来源证明；不创建 tag，不写入或发布 GitHub Release。失败或尚未运行时不宣称包已可用。
5. 获准提交正式 Release 时，核对通过的 run 对应版本和完整提交。只使用该 run 的目标平台产物、清单和 SHA-256，用 `gh attestation verify <文件> --repo No-ni/ZCodium` 验证安装包和清单；Release 标题为 `ZCodium X.Y.Z`，正文使用[更新日志](../../../CHANGELOG.md)对应版本条目；构建 SHA、运行号和校验信息由随包附件保留。tag 必须指向该构建提交，最后才公开为 Latest。来源证明可核对“这些字节由该仓库的哪个工作流构建”，不等于源码没有漏洞或已经过真机验收。
6. 按[预装工具发包检查](acceptance.md#预装工具发包检查)和目标平台验收确认候选包；校验或来源证明不能替代验收。首次的两版真实升级/现网链路由维护者后续单独确认，不作为本次流程设计的已验证项。获准覆盖安装时不自动备份、迁移或清理用户数据。

macOS 的本地签名诊断工具默认检查 `/Applications/ZCodium.app` 与 `~/.zcodium/computer-use` 下的独立 Helper；可显式指定路径。Helper bundle 仍用其组件名 `ZCode Computer Use.app`。诊断不安装或迁移数据。

## 桌面覆盖安装

GitHub 更新器仍只校验、下载和定位；用户手动打开 Windows EXE 或 macOS DMG 中的「安装 ZCodium」。不变更应用身份、签名／公证策略，不写入或清理用户数据。安装权由对应平台安装器独立持有，不能由下载状态推断安装成功。

> 用户打开安装器 → 检查目标 → 确认退出 → 替换程序 → 验证落盘 → 完成／失败恢复

- Windows 沿用上游 NSIS 流程，打包校验、旧文件清理和失败恢复的契约见[安装目录文件保留规范](../../desktop/windows-installer-preserve-files.md)。检查本次安装目录及要替换的注册安装的旧进程；发现占用仅提示「强制退出并继续 / 取消安装」，静默占用则返回失败。强退限定目标路径，确认退出后才清理旧版。每次复制（含重试）前复查目标进程，不沿用强退授权处理后来启动的实例。禁止无视复制错误直接解包；用解包暂存的同一批文件比对落盘 EXE 和 app.asar，通过后才登记、改快捷方式或启动。旧托管程序的完整备份在验证结束前保留；恢复前也必须确认目标已退出，否则保留备份、不写目标、不启动混装程序。
- macOS 正式 arm64 DMG 由同一上游打包入口生成，包含一个独立的 AppKit 安装器及随包负载，不提供直接拖拽主程序的第二条路径。只接受无歧义的既有标准安装位置，首次安装到 /Applications；权限不足、不明副本或退出不成功则停止，不自动提权或另装副本。新包同卷暂存并验证；旧版仍运行时仅在用户确认后强退，再整包替换并验证。失败时还原旧包，不能还原时保留旧包供人工恢复。保留系统隔离与安全提示。发行工作流只读挂载实际 DMG，验证安装器、内嵌负载及与同次构建产物的一致性；挂载命令失败时也检查是否已挂载，未确认卸载前不递归清理挂载目录；不以包体校验代替真实覆盖验收。

## GitHub 应用内更新资产

1. 核对应用版本、所发 tag `vX.Y.Z` 和包体来自同一构建版本；为 Windows x64 和 macOS Apple Silicon（arm64）分别准备正式资产 `ZCodium-X.Y.Z-win-x64.exe` 和 `ZCodium-X.Y.Z-mac-arm64.dmg`。清单针对最终包生成；不发布 Linux 包或 macOS 更新 ZIP。应用只校验并下载，安装由用户自行操作。
2. 清单与安装包一起作为同一 Release 的附件，命名去掉安装包扩展名再加 `.update.json`。内容为 `{ "version": "X.Y.Z", "platform": "win" | "mac", "arch": "x64" | "arm64", "name": "<安装包完整文件名>", "size": <字节数>, "sha512": "<SHA-512 Base64>" }`，摘要和大小取上传的最终文件，不取构建中间文件。
   在工作树内为最终安装包生成清单（例中版本、路径和架构换成当次产物）：

   ```powershell
   node scripts/zcodium/create-update-manifest.mjs <最终安装包> | Set-Content -Encoding utf8 <同名.update.json>
   ```

3. 在草稿核对平台覆盖、清单和包的对应关系，通过目标平台验收后才发布为 Latest 正式 Release。Release 正文即应用内更新说明；不以草稿或预发行版完成交付，亦不重用已经公开发布的版本。

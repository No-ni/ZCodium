# ZCodium 维护状态

本页记录公开维护基线与已知限制。验证边界见[验收场景](acceptance.md)，发行步骤见[同步与发行手册](upstream-and-release.md)。

## 基线

- ZCodium 源码版本为 `4.1.0`，基于已核验的 ZCode `v4.0.0`（`a4b444514`）。ZCodium 版本与上游基线独立。
- 桌面发行目标为 Windows x64 exe 和 Apple Silicon（arm64）macOS dmg。GitHub 构建仅手动触发，产物和更新清单不会由工作流自动发布。

## 未完成事项

- GitHub 正式发行仍须配好签名与公证，再经维护者明确授权运行。公开源码不代表已经发布或验收了安装包。
- 免证书试用须独立验证 GitHub 构建、首装、两版下载与系统交接；当前工程验证不代表 SmartScreen 或 Gatekeeper 放行。
- 应用内更新已有工程回归；实际 GitHub 下载链、Windows 签名覆盖、macOS 打开 DMG 及两版实机升级留待独立验证。
- 桌面和手机远控、真实 Provider、请求记录和本机数据路径的正式版验收以对应场景为准，不用静态源码检查代替。

# ZCodium

[English](README.en.md) · [GitHub Releases](https://github.com/No-ni/ZCodium/releases)

ZCodium 是基于 [ZCode](https://github.com/zai-org/ZCode) 源码维护的独立 fork，支持 Windows 和 macOS。应用使用自有数据目录，不依赖官方账号。

## 相比上游的定制

- **模型与渠道**：管理自定义渠道和模型，支持按渠道选用请求压缩，并改进 OpenAI Responses 续接和图片请求预算。
- **本机用量与请求记录**：在会话中查看请求耗时、Token 和缓存命中等数据，不需要登录官方账号。
- **手机远控**：支持局域网直连和自托管 HTTPS 中继，也可接入自建 AstrBot。
- **桌面更新**：独立版本号，从本仓库的正式 Release 检查更新、查看说明并在应用内下载；不回退到上游更新源。

## 下载与来源验证

正式安装包只从 [本仓库 Releases](https://github.com/No-ni/ZCodium/releases) 下载。从 `4.1.0` 起，正式包按本仓库的手动 GitHub Actions 流程构建；发布时附构建记录和 SHA-256 校验信息。可用 GitHub CLI 核对文件的构建来源：`gh attestation verify <安装包> --repo No-ni/ZCodium`。

免证书试用包与签名正式版分开发行；试用包可在应用内下载更新，但不会替你启动安装。详见[试用构建](docs/specs/zcodium/upstream-and-release.md#免证书试用构建)。

更多说明：[完整定制总表](docs/specs/zcodium/product-boundaries.md) · [自托管部署](docs/specs/zcodium/self-hosted-setup.md) · [维护状态](docs/specs/zcodium/maintenance.md) · [发行手册](docs/specs/zcodium/upstream-and-release.md)

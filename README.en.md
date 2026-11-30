# ZCodium

[简体中文](README.md) · [Changelog](CHANGELOG.md) · [GitHub Releases](https://github.com/No-ni/ZCodium/releases)

ZCodium is an independent fork of [ZCode](https://github.com/zai-org/ZCode) for Windows x64 and macOS on Apple Silicon (arm64). It uses its own local data directory and does not require an upstream account.

## What is different

- **Model providers:** Configure your own providers and models, with per-provider request compression and improved OpenAI Responses continuation and image request limits.
- **Local usage and request history:** See request timing, token usage, and cache hits in the conversation without signing into an upstream account.
- **Mobile remote control:** Connect over LAN or through a self-hosted HTTPS relay; self-hosted AstrBot is also supported.
- **Desktop updates:** Independent versions and in-app release notes and downloads from this repository. No fallback to the upstream update service.

## Downloads and provenance

Download release installers only from [this repository's Releases](https://github.com/No-ni/ZCodium/releases). Installers built by this repository’s manually triggered GitHub Actions workflow will be published with a link to the build and SHA-256 checksums. To verify the build origin of an installer, use `gh attestation verify <installer> --repo No-ni/ZCodium`.

[Product differences](docs/specs/zcodium/product-boundaries.md) · [Self-hosting](docs/specs/zcodium/self-hosted-setup.md) · [Maintenance status](docs/specs/zcodium/maintenance.md) · [Release guide](docs/specs/zcodium/upstream-and-release.md)

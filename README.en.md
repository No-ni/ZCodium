# ZCodium

[简体中文](README.md) · [GitHub Releases](https://github.com/No-ni/ZCodium/releases)

ZCodium is an independent fork of [ZCode](https://github.com/zai-org/ZCode) for Windows and macOS. It uses its own local data directory and does not require an upstream account.

## What is different

- **Model providers:** Configure your own providers and models, with per-provider request compression and improved OpenAI Responses continuation and image request limits.
- **Local usage and request history:** See request timing, token usage, and cache hits in the conversation without signing into an upstream account.
- **Mobile remote control:** Connect over LAN or through a self-hosted HTTPS relay; self-hosted AstrBot is also supported.
- **Desktop updates:** Independent versions and in-app release notes and downloads from this repository. No fallback to the upstream update service.

## Downloads and provenance

Download release installers only from [this repository's Releases](https://github.com/No-ni/ZCodium/releases). Starting with `4.1.0`, releases will link to the manually triggered GitHub Actions run and include SHA-256 checksums. To verify the build origin of an installer, use `gh attestation verify <installer> --repo No-ni/ZCodium`.

Certificate-free trial builds are distributed separately from signed releases. A trial can download its updates in the app without launching the installer. See [trial builds](docs/specs/zcodium/upstream-and-release.md#免证书试用构建).

[Product differences](docs/specs/zcodium/product-boundaries.md) · [Self-hosting](docs/specs/zcodium/self-hosted-setup.md) · [Maintenance status](docs/specs/zcodium/maintenance.md) · [Release guide](docs/specs/zcodium/upstream-and-release.md)

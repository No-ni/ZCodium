import type { GitHubReleaseCheckResult } from "./contract.js";

export const exampleGitHubReleaseCheck = {
  kind: "available",
  version: "4.1.0",
  url: "https://github.com/No-ni/ZCodium/releases/tag/v4.1.0",
  title: "ZCodium v4.1.0",
  markdown: "## 更新说明",
  asset: null,
} satisfies GitHubReleaseCheckResult;

export const exampleGitHubTrialCheck = {
  kind: "available",
  version: "4.1.0",
  url: "https://github.com/No-ni/ZCodium/releases/tag/trial-v4.1.0",
  title: "ZCodium 免证书试用",
  markdown: "## 试用说明",
  asset: null,
} satisfies GitHubReleaseCheckResult;

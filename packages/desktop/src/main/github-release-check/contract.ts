export interface GitHubUpdateTarget {
  platform: "win" | "mac";
  arch: "x64" | "arm64";
  /** 由本机构建身份决定；不从 Release、偏好或 renderer 输入推导。 */
  distribution?: "trial";
}

export interface GitHubUpdateAsset {
  name: string;
  url: string;
  size: number;
  sha512: string;
}

export interface GitHubReleaseOffer {
  version: string;
  url: string;
  title: string;
  markdown: string;
  publishedAt?: string;
  asset: GitHubUpdateAsset | null;
}

export type GitHubReleaseCheckResult =
  | ({ kind: "available" } & GitHubReleaseOffer)
  | { kind: "up-to-date" | "not-published" };

export interface GitHubUpdateTarget {
  platform: "win" | "mac";
  arch: "x64" | "arm64";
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

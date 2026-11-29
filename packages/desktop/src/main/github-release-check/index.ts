import semver from "semver";

import type {
  GitHubReleaseCheckResult,
  GitHubUpdateAsset,
  GitHubUpdateTarget,
} from "./contract.js";

const REPOSITORY = "No-ni/ZCodium";
const RELEASES = "https://github.com/" + REPOSITORY + "/releases";
const LATEST_RELEASE = "https://api.github.com/repos/" + REPOSITORY + "/releases/latest";
const RELEASE_ASSET_PATH = "/" + REPOSITORY + "/releases/download/";
const TRIAL_RELEASE_LIST_SIZE = 20;
const TRIAL_RELEASES =
  "https://api.github.com/repos/" + REPOSITORY + "/releases?per_page=" + TRIAL_RELEASE_LIST_SIZE;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_TRIAL_METADATA_BYTES = 4 * MAX_METADATA_BYTES;
const MAX_MANIFEST_BYTES = 4096;
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024 * 1024;
const STABLE_TAG = /^v\d+\.\d+\.\d+$/u;
const TRIAL_TAG = /^trial-v\d+\.\d+\.\d+$/u;
const ASSET_NAME =
  /^ZCodium-(Trial-)?(\d+\.\d+\.\d+)-(?:win-(?:x64|arm64)\.(?:exe|update\.json)|mac-(?:x64|arm64)\.(?:dmg|update\.json))$/u;

type FetchRelease = (url: string, init: RequestInit) => Promise<Response>;

export type { GitHubReleaseOffer, GitHubUpdateAsset, GitHubUpdateTarget } from "./contract.js";

export function resolveGitHubUpdateTarget(
  platform: string,
  arch: string,
  distribution?: GitHubUpdateTarget["distribution"],
): GitHubUpdateTarget | null {
  if (arch !== "x64" && arch !== "arm64") return null;
  const target = platform === "win32" ? "win" : platform === "darwin" ? "mac" : null;
  return target ? { platform: target, arch, ...(distribution ? { distribution } : {}) } : null;
}

export function isGitHubUpdateNetworkUrl(
  value: string,
  distribution?: GitHubUpdateTarget["distribution"],
): boolean {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.hash) {
    return false;
  }
  if (url.href === (distribution === "trial" ? TRIAL_RELEASES : LATEST_RELEASE)) return true;
  if (url.hostname === "release-assets.githubusercontent.com") {
    // 只放行 GitHub 的 Release 资产路径，不允许 GitHub 提供任意跨站下载跳转。
    return url.pathname.startsWith("/github-production-release-asset/");
  }
  if (url.hostname !== "github.com" || url.search || !url.pathname.startsWith(RELEASE_ASSET_PATH)) {
    return false;
  }
  const [tag, name, ...rest] = url.pathname.slice(RELEASE_ASSET_PATH.length).split("/");
  const match = ASSET_NAME.exec(name ?? "");
  if (!match || rest.length !== 0 || Boolean(match[1]) !== (distribution === "trial"))
    return false;
  const version = match[2];
  const prefix = distribution === "trial" ? "trial-v" : "v";
  return Boolean(semver.valid(version) && tag === prefix + version);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("invalid-release-response");
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let total = 0;
    let decoded = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error("release-response-too-large");
      decoded += decoder.decode(value, { stream: true });
    }
    return JSON.parse(decoded + decoder.decode()) as unknown;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function findUploadedAsset(assets: unknown, name: string, maxBytes: number): number | null {
  if (!Array.isArray(assets)) return null;
  const matching = assets.filter((asset) => isRecord(asset) && asset.name === name);
  const entry: unknown = matching[0];
  if (matching.length !== 1 || !isRecord(entry) || entry.state !== "uploaded") return null;
  const { size } = entry;
  return typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= maxBytes
    ? size
    : null;
}

async function resolveAsset(
  release: Record<string, unknown>,
  version: string,
  tag: string,
  target: GitHubUpdateTarget,
  fetchRelease: FetchRelease,
): Promise<GitHubUpdateAsset | null> {
  const prefix = target.distribution === "trial" ? "ZCodium-Trial-" : "ZCodium-";
  const stem = prefix + version + "-" + target.platform + "-" + target.arch;
  const name = stem + (target.platform === "win" ? ".exe" : ".dmg");
  const manifestName = stem + ".update.json";
  const size = findUploadedAsset(release.assets, name, MAX_PACKAGE_BYTES);
  if (!size || !findUploadedAsset(release.assets, manifestName, MAX_MANIFEST_BYTES)) return null;
  const assetBase = RELEASES + "/download/" + tag + "/";
  try {
    // 调用方的独立更新 Session 对清单和包文件的每一跳使用同一白名单。
    const response = await fetchRelease(assetBase + manifestName, {
      credentials: "omit",
      headers: { accept: "application/json" },
      redirect: "follow",
      signal: AbortSignal.timeout(8_000),
    });
    if (
      !response.ok ||
      (response.url && !isGitHubUpdateNetworkUrl(response.url, target.distribution))
    ) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const manifest = await readBoundedJson(response, MAX_MANIFEST_BYTES);
    if (
      !isRecord(manifest) ||
      manifest.version !== version ||
      manifest.distribution !== target.distribution ||
      manifest.platform !== target.platform ||
      manifest.arch !== target.arch ||
      manifest.name !== name ||
      manifest.size !== size ||
      typeof manifest.sha512 !== "string" ||
      !/^[a-zA-Z0-9+/]{86}==$/u.test(manifest.sha512) ||
      Buffer.from(manifest.sha512, "base64").toString("base64") !== manifest.sha512
    ) {
      return null;
    }
    return { name, url: assetBase + name, size, sha512: manifest.sha512 };
  } catch {
    // 清单缺失或不可信只影响应用内下载；同一条 Release 的可读说明仍然可看。
    return null;
  }
}

function getTrialVersion(entry: Record<string, unknown>): string | null {
  const tag = entry.tag_name;
  return entry.draft === false &&
    entry.prerelease === true &&
    typeof tag === "string" &&
    TRIAL_TAG.test(tag)
    ? semver.valid(tag.slice("trial-".length))
    : null;
}

function findTrialRelease(value: unknown): Record<string, unknown> | null {
  if (!Array.isArray(value) || value.length > TRIAL_RELEASE_LIST_SIZE) {
    throw new Error("invalid-release");
  }
  let newest: { version: string; entry: Record<string, unknown> } | undefined;
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const version = getTrialVersion(entry);
    if (version && (!newest || semver.gt(version, newest.version))) newest = { version, entry };
  }
  return newest?.entry ?? null;
}

export async function checkLatestGitHubRelease(
  currentVersion: string,
  fetchRelease: FetchRelease,
  target?: GitHubUpdateTarget,
): Promise<GitHubReleaseCheckResult> {
  const current = semver.valid(currentVersion);
  if (!current) throw new Error("invalid-current-version");
  const trial = target?.distribution === "trial";
  const response = await fetchRelease(trial ? TRIAL_RELEASES : LATEST_RELEASE, {
    credentials: "omit",
    headers: { accept: "application/vnd.github+json" },
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (response.status === 404) {
    void response.body?.cancel().catch(() => undefined);
    return { kind: "not-published" };
  }
  if (!response.ok || response.redirected) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("release-check-failed");
  }
  const value = await readBoundedJson(response, trial ? MAX_TRIAL_METADATA_BYTES : MAX_METADATA_BYTES);
  const release = trial ? findTrialRelease(value) : value;
  if (trial && release === null) return { kind: "not-published" };
  if (!isRecord(release)) throw new Error("invalid-release");
  const { tag_name: tag, draft, prerelease } = release;
  if (
    typeof tag !== "string" ||
    (!trial && (draft !== false || prerelease !== false || !STABLE_TAG.test(tag)))
  ) {
    throw new Error("invalid-release");
  }
  const version = trial ? getTrialVersion(release) : semver.valid(tag);
  if (!version) throw new Error("invalid-release-version");
  if (!semver.gt(version, current)) return { kind: "up-to-date" };
  const title =
    typeof release.name === "string"
      ? release.name
          .replace(/\p{Cc}/gu, " ")
          .trim()
          .slice(0, 256)
      : "";
  const markdown = typeof release.body === "string" ? release.body.trim().slice(0, 48_000) : "";
  const publishedAt =
    typeof release.published_at === "string" ? Date.parse(release.published_at) : NaN;
  return {
    kind: "available",
    version,
    url: RELEASES + "/tag/" + tag,
    title: title || tag,
    markdown,
    ...(Number.isFinite(publishedAt) ? { publishedAt: new Date(publishedAt).toISOString() } : {}),
    asset: target ? await resolveAsset(release, version, tag, target, fetchRelease) : null,
  };
}

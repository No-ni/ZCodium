import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import type { Session } from "electron";
import type { CustomPublishOptions } from "builder-util-runtime";
import type { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import updaterPackage, {
  type AppUpdater,
  type ResolvedUpdateFileInfo,
  type UpdateInfo,
} from "electron-updater";
import type { DownloadUpdateOptions } from "electron-updater/out/AppUpdater.js";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";

import type { GitHubReleaseOffer, GitHubUpdateAsset, GitHubUpdateTarget } from "./contract.js";
import { checkLatestGitHubRelease, isGitHubUpdateNetworkUrl } from "./index.js";

interface GitHubProviderOptions extends CustomPublishOptions {
  currentVersion: string;
  target: GitHubUpdateTarget;
  fetchRelease: (url: string, init: RequestInit) => Promise<Response>;
}

interface GitHubUpdateInfo extends UpdateInfo {
  zcodiumGitHubRelease?: GitHubReleaseOffer;
  zcodeReleaseChannel: "stable";
}

class GitHubUpdateProvider extends updaterPackage.Provider<GitHubUpdateInfo> {
  private readonly options: GitHubProviderOptions;

  constructor(
    options: CustomPublishOptions,
    _updater: AppUpdater,
    runtime: ProviderRuntimeOptions,
  ) {
    super(runtime);
    this.options = options as GitHubProviderOptions;
  }

  override async getLatestVersion(): Promise<GitHubUpdateInfo> {
    const result = await checkLatestGitHubRelease(
      this.options.currentVersion,
      this.options.fetchRelease,
      this.options.target,
    );
    if (result.kind !== "available") {
      return {
        version: this.options.currentVersion,
        files: [],
        path: "",
        sha512: "",
        releaseDate: "",
        zcodeReleaseChannel: "stable",
      };
    }
    const { asset } = result;
    return {
      version: result.version,
      releaseName: result.title,
      releaseNotes: result.markdown,
      releaseDate: result.publishedAt ?? "",
      files: asset ? [{ url: asset.name, size: asset.size, sha512: asset.sha512 }] : [],
      path: asset?.name ?? "",
      sha512: asset?.sha512 ?? "",
      zcodiumGitHubRelease: result,
      zcodeReleaseChannel: "stable",
    };
  }

  override resolveFiles(info: GitHubUpdateInfo): ResolvedUpdateFileInfo[] {
    const asset = info.zcodiumGitHubRelease?.asset;
    if (!asset || !isGitHubUpdateNetworkUrl(asset.url))
      throw new Error("github-update-asset-missing");
    return [
      {
        url: new URL(asset.url),
        info: { url: asset.name, size: asset.size, sha512: asset.sha512 },
      },
    ];
  }
}

export function configureGitHubUpdateProvider(
  updater: AppUpdater,
  target: GitHubUpdateTarget,
  currentVersion: string,
): void {
  const session: Session = updater.netSession;
  // electron-updater 重定向时会重发请求。只校验清单原始 URL 不够；在它的专用 Session 逐跳拦截。
  session.webRequest.onBeforeRequest(({ url }, callback) => {
    callback({ cancel: !isGitHubUpdateNetworkUrl(url) });
  });
  const options: GitHubProviderOptions = {
    provider: "custom",
    updateProvider: GitHubUpdateProvider,
    currentVersion,
    target,
    // 不使用 Provider.httpRequest，否则会复用 electron-updater 生成的分流标识请求头。
    fetchRelease: (url: string, init: RequestInit) => session.fetch(url, init),
  };
  updater.setFeedURL(options);
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.disableDifferentialDownload = true;
}

// MacUpdater 的重启安装只认 ZIP；此适配仍使用同一下载、缓存、哈希和取消机制，但只交付 DMG。
export class GitHubDmgUpdater extends updaterPackage.AppUpdater {
  constructor() {
    super(null);
  }

  override quitAndInstall(): never {
    throw new Error("github-dmg-requires-user-open");
  }

  protected override async doDownloadUpdate(downloadOptions: DownloadUpdateOptions) {
    const { info, provider } = downloadOptions.updateInfoAndProvider;
    const [file] = provider.resolveFiles(info);
    if (!file?.url.pathname.endsWith(".dmg")) throw new Error("github-update-dmg-missing");
    // 执行器在锁定版本实例上可用，但未暴露在 npm 类型声明，复用其进度、校验与取消。
    const { httpExecutor } = this as unknown as {
      httpExecutor: Pick<ElectronHttpExecutor, "download">;
    };
    return this.executeDownload({
      fileExtension: "dmg",
      fileInfo: file,
      downloadUpdateOptions: downloadOptions,
      task: async (destination, options) => {
        await httpExecutor.download(file.url, destination, options);
      },
      done: (event) => {
        this.dispatchUpdateDownloaded(event);
        return Promise.resolve();
      },
    });
  }
}

export async function verifyGitHubUpdateFile(
  path: string,
  asset: GitHubUpdateAsset,
): Promise<boolean> {
  if (basename(path) !== asset.name) return false;
  // 复用缓存/打开 DMG 前复查完整文件，不将上一次 release notes 视为文件仍完好的证据。
  try {
    const file = await open(path, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== asset.size) return false;
      const hash = createHash("sha512");
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      return hash.digest("base64") === asset.sha512;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

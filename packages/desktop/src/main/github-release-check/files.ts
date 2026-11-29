import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, open, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { GitHubUpdateAsset } from "./contract.js";

const execFileAsync = promisify(execFile);

export async function retainGitHubDownloadSafetyMark(
  path: string,
  platform: "win32" | "darwin",
): Promise<void> {
  if (platform !== process.platform) throw new Error("github-update-file-platform-mismatch");
  // Electron 的下载缓存不经过浏览器的安全标记。只补网络来源标记，从不移除或绕过系统检查。
  if (platform === "win32") {
    await writeFile(path + ":Zone.Identifier", "[ZoneTransfer]\r\nZoneId=3\r\n");
    return;
  }
  await execFileAsync("/usr/bin/xattr", [
    "-w",
    "com.apple.quarantine",
    `0081;${Math.floor(Date.now() / 1000).toString(16)};ZCodium;`,
    path,
  ]);
}

export async function verifyGitHubUpdateFile(
  path: string,
  asset: GitHubUpdateAsset,
): Promise<boolean> {
  if (basename(path) !== asset.name) return false;
  // 复用缓存/打开 DMG 前复查完整文件，不将上一次 release notes 视为文件仍完好的证据。
  try {
    if (!(await lstat(path)).isFile()) return false;
    const file = await open(path, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== asset.size) return false;
      const hash = createHash("sha512");
      let size = 0;
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        size += chunk.length;
        if (size > asset.size) return false;
        hash.update(chunk);
      }
      return size === asset.size && hash.digest("base64") === asset.sha512;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const versionPart = "(?:0|[1-9][0-9]*)";
const namePattern = new RegExp(
  "^ZCodium-(Trial-)?(" +
    versionPart +
    "\\." +
    versionPart +
    "\\." +
    versionPart +
    ")-(win|mac)-(x64|arm64)\\.(exe|dmg)$",
  "u",
);
const maxSize = 2 * 1024 * 1024 * 1024;

export async function createUpdateManifest(path) {
  const name = basename(path);
  const match = namePattern.exec(name);
  if (!match) throw new Error("invalid-release-asset-name");
  const [, trial, version, platform, arch, extension] = match;
  if (extension !== (platform === "win" ? "exe" : "dmg"))
    throw new Error("invalid-release-asset-type");
  // 只能对发布时的最终资产生成；此命令不签名、不上传或替换任何文件。
  const file = await open(path, "r");
  let stream;
  try {
    const initial = await file.stat();
    if (!initial.isFile() || initial.size <= 0 || initial.size > maxSize)
      throw new Error("invalid-release-asset-size");
    const hash = createHash("sha512");
    let size = 0;
    stream = file.createReadStream({ autoClose: false });
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > initial.size) throw new Error("release-asset-changed");
      hash.update(chunk);
    }
    const final = await file.stat();
    if (size !== initial.size || final.size !== size || final.mtimeMs !== initial.mtimeMs)
      throw new Error("release-asset-changed");
    return {
      version, platform, arch, name, size, sha512: hash.digest("base64"),
      ...(trial ? { distribution: "trial" } : {}),
    };
  } finally {
    await file.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error("usage");
    const manifest = await createUpdateManifest(process.argv[2]);
    process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
  } catch {
    process.stderr.write(
      "Cannot generate update manifest. Pass one final ZCodium installer with a supported release filename.\n",
    );
    process.exitCode = 1;
  }
}

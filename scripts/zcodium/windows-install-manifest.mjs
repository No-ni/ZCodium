import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const WINDOWS_INSTALL_MANIFEST_NAME = ".zcode-install-manifest";
// electron-builder 的 NSIS 目标在 afterPack 之后注入 elevate.exe 并回写 win-unpacked，
// 清单必须包含这个最终载荷文件；它不是 afterPack 时可由目录枚举得到的。
export const WINDOWS_NSIS_ELEVATE_FILE = "resources\\elevate.exe";

function normalizeExtraFile(file) {
  const normalized = file.replaceAll("/", "\\");
  if (!normalized || normalized.startsWith("\\") || normalized.split("\\").includes("..")) {
    throw new Error("Windows install manifest extra file must be a safe relative path");
  }
  return normalized;
}

async function collectWindowsPayloadFiles(root, extraFiles = []) {
  const files = [];
  const visit = async (directory, relativeDirectory = "") => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      // 官方算法在清单不存在时写入；额外跳过清单自身，保证重复写入和复核幂等。
      if (!relativeDirectory && entry.name.toLowerCase() === WINDOWS_INSTALL_MANIFEST_NAME) continue;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath, relativePath);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        files.push(relativePath.replaceAll("/", "\\"));
      }
    }
  };
  await visit(root);
  for (const file of extraFiles) {
    const normalized = normalizeExtraFile(file);
    if (!files.includes(normalized)) files.push(normalized);
  }
  files.sort();
  return files;
}

function formatManifest(files) {
  return `${files.join("\r\n")}\r\n`;
}

export async function writeWindowsInstallManifest(root, extraFiles = []) {
  const files = await collectWindowsPayloadFiles(root, extraFiles);
  await writeFile(join(root, WINDOWS_INSTALL_MANIFEST_NAME), formatManifest(files), "utf8");
}

export async function verifyWindowsInstallManifest(root, extraFiles = []) {
  const expected = formatManifest(await collectWindowsPayloadFiles(root, extraFiles));
  const actual = await readFile(join(root, WINDOWS_INSTALL_MANIFEST_NAME), "utf8").catch(() => {
    throw new Error("Windows install manifest is missing or unreadable");
  });
  if (actual !== expected) throw new Error("Windows install manifest does not match the packaged payload");
}

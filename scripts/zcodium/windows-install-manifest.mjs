import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const WINDOWS_INSTALL_MANIFEST_NAME = ".zcode-install-manifest";

async function collectWindowsPayloadFiles(root) {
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
  files.sort();
  return files;
}

function formatManifest(files) {
  return `${files.join("\r\n")}\r\n`;
}

export async function writeWindowsInstallManifest(root) {
  const files = await collectWindowsPayloadFiles(root);
  await writeFile(join(root, WINDOWS_INSTALL_MANIFEST_NAME), formatManifest(files), "utf8");
}

export async function verifyWindowsInstallManifest(root) {
  const expected = formatManifest(await collectWindowsPayloadFiles(root));
  const actual = await readFile(join(root, WINDOWS_INSTALL_MANIFEST_NAME), "utf8").catch(() => {
    throw new Error("Windows install manifest is missing or unreadable");
  });
  if (actual !== expected) throw new Error("Windows install manifest does not match the packaged payload");
}

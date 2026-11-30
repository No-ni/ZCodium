import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { execFile } from "node:child_process";

const exec = promisify(execFile);
export const macInstallerName = "Install ZCodium.app";
const archiveName = "ZCodium-payload.zip";
const executableName = "install-zcodium";
const payloadName = "ZCodium.app";
const keyFiles = [
  "Contents/Info.plist",
  "Contents/MacOS/ZCodium",
  "Contents/Resources/app.asar",
  "Contents/Frameworks/Electron Framework.framework/Electron Framework",
];

export function swiftDiagnostic(stderr) {
  if (typeof stderr !== "string") return "";
  // 只保留编译诊断首行，丢弃代码片段、调用命令及机器路径。
  return stripVTControlCharacters(stderr)
    .split(/\r?\n/u)
    .flatMap((line) => {
      const match = line.match(
        /^(?:(?:.*[\\/])?(macos-installer\.swift):(\d+):(\d+):\s*|(?:swiftc|xcrun):\s*)?(error|fatal error|warning|note):\s*(.+)$/u,
      );
      if (!match) return [];
      const [, file, row, column, level, message] = match;
      const safe = message
        .replace(/(['"])(?:[a-z][a-z0-9+.-]*:\/\/|[a-z]:[\\/]|\/)[^\r\n'"]*\1/giu, "$1<path>$1")
        .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|[a-z]:[\\/]|\/)[^\s'"`<>]+/giu, "<path>")
        .replace(/\p{Cc}/gu, " ")
        .slice(0, 220);
      return [`${file ? `${file}:${row}:${column}: ` : ""}${level}: ${safe}`];
    })
    .slice(0, 8)
    .join("\n");
}

async function command(tool, args) {
  try {
    return (await exec(tool, args, { encoding: "utf8" })).stdout.trim();
  } catch (error) {
    if (tool === "/usr/bin/xcrun" && args[0] === "swiftc") {
      const detail = swiftDiagnostic(error.stderr);
      const status = Number.isInteger(error.code) ? ` (exit ${error.code})` : "";
      throw new Error(`macOS installer Swift compilation failed${status}${detail ? `:\n${detail}` : ""}`);
    }
    throw new Error(`macOS installer check failed: ${tool.split("/").pop()}`);
  }
}

async function compileMacInstaller(directory, output) {
  await command("/usr/bin/xcrun", [
    "swiftc",
    "-parse-as-library",
    "-swift-version",
    "5",
    "-target",
    "arm64-apple-macos12.0",
    "-O",
    "-module-cache-path",
    join(directory, "swift-cache"),
    resolve(import.meta.dirname, "macos-installer.swift"),
    "-o",
    output,
  ]);
}

async function preflightCompile() {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("macOS installer preflight requires Apple Silicon and Xcode");
  const root = await realpath(resolve(import.meta.dirname, "../.."));
  const scratch = join(root, ".tmp");
  await mkdir(scratch, { recursive: true });
  if ((await realpath(scratch)) !== scratch) throw new Error("linked preflight directory");
  const stage = await mkdtemp(join(scratch, "swift-installer-preflight-"));
  try {
    await compileMacInstaller(stage, join(stage, executableName));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  console.log("macOS arm64 installer compiled and linked");
}

async function requireWorkspaceOutput(path) {
  const root = await realpath(resolve(import.meta.dirname, "../.."));
  const parent = await realpath(dirname(path));
  const subpath = relative(root, parent);
  if (!subpath || subpath === ".." || subpath.startsWith("../") || isAbsolute(subpath)) {
    throw new Error("macOS installer output must stay in the workspace");
  }
  return parent;
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function plistText(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function plistValue(app, key, run = command) {
  return run("/usr/bin/plutil", [
    "-extract",
    key,
    "raw",
    "-o",
    "-",
    join(app, "Contents/Info.plist"),
  ]);
}

async function verifyCode(app, binary, run = command) {
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  if ((await run("/usr/bin/lipo", ["-archs", join(app, binary)])) !== "arm64") {
    throw new Error("macOS installer or payload is not arm64");
  }
}

// 正式版继续使用上游 Electron 打包产物；仅在签名完成后创建 DMG 的安装入口。
export async function stageMacInstaller({ appPath, destination, iconPath }) {
  const parent = await requireWorkspaceOutput(destination);
  if (destination !== join(parent, macInstallerName))
    throw new Error("unexpected macOS installer output");
  const stage = await mkdtemp(join(parent, ".mac-installer-"));
  const app = join(stage, macInstallerName);
  try {
    await verifyCode(appPath, "Contents/MacOS/ZCodium");
    const [version, appId] = await Promise.all([
      plistValue(appPath, "CFBundleShortVersionString"),
      plistValue(appPath, "CFBundleIdentifier"),
    ]);
    const resources = join(app, "Contents", "Resources");
    const binary = join(app, "Contents", "MacOS", executableName);
    await mkdir(resources, { recursive: true });
    await mkdir(dirname(binary));
    await copyFile(iconPath, join(resources, "Installer.icns"));
    const archive = join(resources, archiveName);
    // 保留框架内的符号链接；将负载内嵌而不是依赖挂载卷相邻路径（App Translocation）。
    await command("/usr/bin/ditto", ["-c", "-k", "--keepParent", appPath, archive]);
    const fields = {
      CFBundleExecutable: executableName,
      CFBundleIdentifier: `${appId}.installer`,
      CFBundleName: "Install ZCodium",
      CFBundleDisplayName: "Install ZCodium",
      CFBundleShortVersionString: version,
      CFBundleVersion: version,
      CFBundlePackageType: "APPL",
      CFBundleIconFile: "Installer.icns",
      LSMinimumSystemVersion: "12.0",
      ZCodiumPayloadIdentifier: appId,
      ZCodiumPayloadSHA256: await sha256(archive),
    };
    const plist = Object.entries(fields)
      .map(([key, value]) => `<key>${key}</key><string>${plistText(value)}</string>`)
      .join("\n");
    await writeFile(
      join(app, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${plist}</dict></plist>\n`,
    );
    const localization = join(resources, "zh-Hans.lproj");
    await mkdir(localization);
    await writeFile(
      join(localization, "InfoPlist.strings"),
      'CFBundleDisplayName = "安装 ZCodium";\n',
    );
    await compileMacInstaller(stage, binary);
    await command("/usr/bin/codesign", ["--sign", "-", app]);
    await verifyCode(app, `Contents/MacOS/${executableName}`);
    // 这是 dist 内的固定输入，不覆盖 checkout 内的源码和已有真实应用目录。
    await rm(destination, { recursive: true, force: true });
    await command("/bin/mv", [app, destination]);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function volumeIsMounted(mount, scratch) {
  try {
    return (await stat(mount)).dev !== (await stat(scratch)).dev;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw new Error("DMG mount state could not be read safely");
  }
}

export async function verifyMacInstallerImage(
  { dmg, original },
  { run = command, isMounted = volumeIsMounted } = {},
) {
  const scratch = await mkdtemp(join(await requireWorkspaceOutput(dmg), ".verify-installer-"));
  const mount = join(scratch, "volume");
  let attached = false;
  let verificationError;
  try {
    await mkdir(mount);
    await run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg]);
    attached = true;
    const entries = (await readdir(mount)).filter((entry) => !entry.startsWith("."));
    if (entries.length !== 1 || entries[0] !== macInstallerName)
      throw new Error("unexpected DMG entry");
    const installer = join(mount, macInstallerName);
    await verifyCode(installer, `Contents/MacOS/${executableName}`, run);
    const archive = join(installer, "Contents", "Resources", archiveName);
    if (
      !(await lstat(archive)).isFile() ||
      (await sha256(archive)) !== (await plistValue(installer, "ZCodiumPayloadSHA256", run))
    ) {
      throw new Error("DMG archive verification failed");
    }
    const unpacked = join(scratch, "unpacked");
    await mkdir(unpacked);
    await run("/usr/bin/ditto", ["-x", "-k", archive, unpacked]);
    const payload = join(unpacked, payloadName);
    await verifyCode(payload, "Contents/MacOS/ZCodium", run);
    for (const relative of keyFiles) {
      if ((await sha256(join(payload, relative))) !== (await sha256(join(original, relative)))) {
        throw new Error("DMG payload differs from this build");
      }
    }
    for (const [key, installerKey] of [
      ["CFBundleIdentifier", "ZCodiumPayloadIdentifier"],
      ["CFBundleShortVersionString", "CFBundleShortVersionString"],
    ]) {
      if (
        (await plistValue(payload, key, run)) !== (await plistValue(installer, installerKey, run))
      ) {
        throw new Error("DMG installer metadata differs from payload");
      }
    }
  } catch (error) {
    verificationError = error;
  }
  try {
    // attach 可能已经挂载卷却仍报错；不能只用命令退出结果判断。先单独移除空挂载点，
    // 即使设备检查漏判，也绝不递归进入一个活动卷或仍含内容的目录。
    if (attached || (await isMounted(mount, scratch))) {
      await run("/usr/bin/hdiutil", ["detach", mount]);
    }
    try {
      await rmdir(mount);
    } catch (error) {
      if (error?.code !== "ENOENT") throw new Error("DMG mount point could not be removed safely");
    }
    await rm(scratch, { recursive: true, force: true });
  } catch (cleanupError) {
    if (verificationError) {
      throw new AggregateError(
        [verificationError, cleanupError],
        "DMG verification and cleanup failed",
      );
    }
    throw cleanupError;
  }
  if (verificationError) throw verificationError;
}

if (import.meta.main && process.argv[2] === "--preflight-compile") {
  await preflightCompile();
} else if (import.meta.main) {
  const [dmg, original] = process.argv.slice(2);
  if (process.platform !== "darwin" || !dmg || !original)
    throw new Error("expected macOS DMG and built application");
  await verifyMacInstallerImage({ dmg: resolve(dmg), original: resolve(original) });
  console.log("macOS DMG installer and embedded payload verified");
}

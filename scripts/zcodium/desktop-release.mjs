import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createUpdateManifest } from "./create-update-manifest.mjs";
import { isLocalInstructionPath } from "../local-agent-instructions.mjs";

const repository = "No-ni/ZCodium";
const root = fileURLToPath(new URL("../../", import.meta.url));
const runGit = promisify(execFile);
const digestPattern = /^[0-9a-f]{40}$/u;
const stablePattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;

function parseStable(value) {
  if (typeof value !== "string") return null;
  const match = stablePattern.exec(value);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function compareStable(left, right) {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function validateReleaseRequest({
  requestedVersion,
  sourceSha,
  actualSha,
  pkg,
  npmLock,
  tracked,
}) {
  if (
    !parseStable(requestedVersion) ||
    pkg.version !== requestedVersion ||
    npmLock.version !== requestedVersion ||
    npmLock.packages?.[""]?.version !== requestedVersion
  ) {
    throw new Error("release-version-does-not-match-committed-metadata");
  }
  if (!digestPattern.test(sourceSha) || sourceSha !== actualSha) {
    throw new Error("release-commit-does-not-match-checkout");
  }
  if (tracked.some(isLocalInstructionPath))
    throw new Error("local-agent-instructions-are-still-tracked");
}

function requireReleaseMode(value) {
  if (value !== "signed" && value !== "trial") throw new Error("invalid-release-mode");
  return value;
}

export function validateReleaseOrder(version, releases, mode = "signed") {
  const trial = requireReleaseMode(mode) === "trial";
  const candidate = parseStable(version);
  if (!candidate || !Array.isArray(releases)) throw new Error("invalid-release-metadata");
  for (const release of releases) {
    if (
      !release ||
      typeof release.draft !== "boolean" ||
      typeof release.prerelease !== "boolean" ||
      typeof release.tag_name !== "string"
    )
      throw new Error("invalid-release-metadata");
    if (release.draft || release.prerelease !== trial) continue;
    if (trial && !release.tag_name.startsWith("trial-v")) continue;
    const published = parseStable(
      trial ? release.tag_name.slice("trial-v".length) : release.tag_name.replace(/^v/u, ""),
    );
    if (published && compareStable(candidate, published) <= 0) {
      throw new Error(trial
        ? "release-version-is-not-newer-than-all-published-trial-versions"
        : "release-version-is-not-newer-than-all-published-stable-versions");
    }
  }
}

export function parseReleaseToolchain(mise, pkg) {
  const tools = /^\[tools\][\t ]*\r?\n([^[]+)/mu.exec(mise)?.[1] ?? "";
  const nodeVersion = /^node\s*=\s*"([0-9.]+)"\s*$/mu.exec(tools)?.[1];
  const pnpmVersion = /^pnpm\s*=\s*"([0-9.]+)"\s*$/mu.exec(tools)?.[1];
  if (
    !parseStable(nodeVersion) ||
    !parseStable(pnpmVersion) ||
    pkg.packageManager !== "pnpm@" + pnpmVersion
  ) {
    throw new Error("release-toolchain-locks-disagree");
  }
  return { nodeVersion, pnpmVersion };
}

export function assetLayout(version, platform, arch, mode = "signed") {
  const trial = requireReleaseMode(mode) === "trial";
  if (
    !parseStable(version) ||
    !["win", "mac"].includes(platform) ||
    !["x64", "arm64"].includes(arch)
  ) {
    throw new Error("unsupported-release-target");
  }
  const target = platform + "-" + arch;
  const stem = (trial ? "ZCodium-Trial-" : "ZCodium-") + version + "-" + target;
  return {
    target,
    installer: stem + (platform === "win" ? ".exe" : ".dmg"),
    manifest: stem + ".update.json",
    buildInfo: stem + ".build.json",
    checksums: stem + ".sha256.txt",
  };
}

export async function readTrackedLocalInstructionPaths(cwd = root) {
  // 真实仓库的全量路径已超过 execFile 默认的 1 MiB；让 Git 先按文件名筛选，
  // 仍拦截根目录及所有子目录中任意大小写的本地指令文件，不放宽入场条件。
  try {
    const { stdout } = await runGit(
      "git",
      ["ls-files", "-z", "--", ":(glob,icase)**/agents.md", ":(glob,icase)**/subagents.md"],
      { cwd },
    );
    return stdout.split("\0").filter(Boolean);
  } catch {
    throw new Error("could-not-scan-local-instruction-paths");
  }
}

async function checkedOutCommit() {
  const { stdout } = await runGit("git", ["rev-parse", "HEAD"], { cwd: root });
  return stdout.trim();
}

function requireWorkflow() {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    process.env.GITHUB_REPOSITORY !== repository
  )
    throw new Error("not-an-authorized-release-run");
}

async function gate() {
  requireWorkflow();
  const mode = requireReleaseMode(process.env.RELEASE_MODE);
  const version = process.env.RELEASE_VERSION;
  const sha = process.env.RELEASE_SOURCE_SHA;
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_OUTPUT || process.env.GITHUB_SHA !== sha) {
    throw new Error("missing-release-context");
  }
  const [pkg, npmLock, actualSha, tracked, mise] = await Promise.all([
    readFile(join(root, "package.json"), "utf8").then(JSON.parse),
    readFile(join(root, "package-lock.json"), "utf8").then(JSON.parse),
    checkedOutCommit(),
    readTrackedLocalInstructionPaths(),
    readFile(join(root, "mise.toml"), "utf8"),
  ]);
  validateReleaseRequest({
    requestedVersion: version,
    sourceSha: sha,
    actualSha,
    pkg,
    npmLock,
    tracked,
  });
  const { nodeVersion, pnpmVersion } = parseReleaseToolchain(mise, pkg);
  // 不能只查标为 Latest 的一项：较高版本即便未标 Latest，也不能少查或同号覆盖。
  for (let page = 1; page <= 100; page++) {
    const response = await fetch(
      "https://api.github.com/repos/" + repository + "/releases?per_page=100&page=" + page,
      {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          accept: "application/vnd.github+json",
          authorization: "Bearer " + process.env.GITHUB_TOKEN,
        },
      },
    );
    if (!response.ok) throw new Error("could-not-verify-published-release-order");
    const records = await response.json();
    validateReleaseOrder(version, records, mode);
    if (records.length < 100) {
      await appendFile(
        process.env.GITHUB_OUTPUT,
        "node_version=" + nodeVersion + "\npnpm_version=" + pnpmVersion + "\n",
      );
      return;
    }
  }
  throw new Error("could-not-verify-entire-release-history");
}

async function fileSha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function collect() {
  requireWorkflow();
  const mode = requireReleaseMode(process.env.RELEASE_MODE);
  const version = process.env.RELEASE_VERSION;
  const sha = process.env.RELEASE_SOURCE_SHA;
  const platform = process.env.ZCODE_TARGET_OS;
  const arch = process.env.ZCODE_TARGET_ARCH;
  const { target, installer, manifest, buildInfo, checksums } = assetLayout(
    version,
    platform,
    arch,
    mode,
  );
  if (
    sha !== process.env.GITHUB_SHA ||
    !digestPattern.test(sha) ||
    (await checkedOutCommit()) !== sha ||
    !/^[0-9]+$/u.test(process.env.GITHUB_RUN_ID ?? "") ||
    !/^[0-9]+$/u.test(process.env.GITHUB_RUN_ATTEMPT ?? "")
  ) {
    throw new Error("invalid-release-build-context");
  }
  if (process.env.ZCODE_DESKTOP_DIST_DIR !== "dist-ci")
    throw new Error("invalid-release-output-directory");
  const desktop = join(root, "packages", "desktop");
  const output = join(desktop, "dist-ci", installer);
  const meta = JSON.parse(
    await readFile(join(desktop, "out", "metadata", "build-meta.json"), "utf8"),
  );
  if (
    meta.appVersion !== version ||
    (meta.certificateFreeTrial === true) !== (mode === "trial") ||
    !/^[0-9a-f]{8,40}$/u.test(meta.buildCommitId ?? "") ||
    !sha.startsWith(meta.buildCommitId)
  ) {
    throw new Error("release-build-metadata-does-not-match");
  }
  if (!(await lstat(output)).isFile()) throw new Error("missing-final-release-installer");
  const stageRoot = join(root, "dist", "desktop-release");
  await mkdir(stageRoot, { recursive: true });
  const stage = join(stageRoot, target);
  await mkdir(stage);
  const stagedFile = join(stage, installer);
  await copyFile(output, stagedFile);
  await writeFile(
    join(stage, manifest),
    JSON.stringify(await createUpdateManifest(stagedFile), null, 2) + "\n",
  );
  await writeFile(
    join(stage, buildInfo),
    JSON.stringify(
      {
        version,
        platform,
        arch,
        releaseMode: mode,
        sourceCommit: sha,
        workflowRun:
          "https://github.com/" + repository + "/actions/runs/" + process.env.GITHUB_RUN_ID,
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
        node: process.version,
      },
      null,
      2,
    ) + "\n",
  );
  const checksumLines = await Promise.all(
    [installer, manifest, buildInfo].map(async (name) => {
      return (await fileSha256(join(stage, name))) + "  " + name;
    }),
  );
  await writeFile(join(stage, checksums), checksumLines.join("\n") + "\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    if (process.argv[2] === "gate") await gate();
    else if (process.argv[2] === "collect") await collect();
    else throw new Error("invalid-release-command");
  } catch (error) {
    // 日志只记录本脚本的固定错误口径，不输出网络响应或签名环境。
    const message =
      error instanceof Error && /^[a-z]+(?:-[a-z]+)+$/u.test(error.message)
        ? error.message
        : "release-step-failed";
    console.error(message);
    process.exitCode = 1;
  }
}

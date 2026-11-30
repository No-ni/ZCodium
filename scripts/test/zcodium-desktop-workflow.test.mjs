import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { isLocalInstructionPath } from "../local-agent-instructions.mjs";
import {
  assetLayout,
  parseReleaseToolchain,
  readTrackedLocalInstructionPaths,
  validateReleaseOrder,
  validateReleaseRequest,
} from "../zcodium/desktop-release.mjs";

const read = (file) => readFile(new URL("../../" + file, import.meta.url), "utf8");

async function workflow() {
  return parse(await read(".github/workflows/desktop.yml"));
}

test("release workflow is owner-dispatched only and publishes no GitHub Release", async () => {
  const value = await workflow();
  assert.deepEqual(Object.keys(value.on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(value.on.workflow_dispatch.inputs), ["version", "source_sha"]);
  assert.deepEqual(value.permissions, { contents: "read" });
  const guard = value.jobs.prepare.steps[0].run;
  assert.match(guard, /GITHUB_ACTOR.*REPOSITORY_OWNER/u);
  assert.match(guard, /TRIGGERING_ACTOR.*REPOSITORY_OWNER/u);
  assert.match(guard, /GITHUB_REF.*DEFAULT_BRANCH/u);
  assert.match(guard, /REF_PROTECTED.*true/u);
  assert.match(guard, /RELEASE_SOURCE_SHA.*GITHUB_SHA/u);
  const source = await read(".github/workflows/desktop.yml");
  assert.doesNotMatch(source, /contents:\s*write|gh release|git (?:push|tag)|\\\$\{\{/u);
  const bundle = await read("packages/desktop/scripts/bundle.mjs");
  assert.match(bundle, /"--publish",\s*"never"/u);
});

test("packaging reuses upstream commands on the approved targets without certificate credentials", async () => {
  const { jobs } = await workflow();
  assert.deepEqual(jobs.package.needs, ["prepare", "checks"]);
  assert(jobs.checks.steps.some((step) => step.run === "pnpm db:schema:check"));
  assert.deepEqual(jobs.package.strategy.matrix.include, [
    { platform: "win", arch: "x64", image: "windows-2022" },
    { platform: "mac", arch: "arm64", image: "macos-15" },
  ]);
  assert.equal(jobs.checks.env.ELECTRON_SKIP_BINARY_DOWNLOAD, "1");
  assert.equal(jobs.package.environment, undefined);
  assert.equal(jobs.package.env.ZCODIUM_GITHUB_MANUAL_RELEASE, "1");
  for (const job of Object.values(jobs)) {
    for (const step of job.steps) {
      if (step.uses?.startsWith("actions/checkout@")) {
        assert.equal(step.with.ref, "$" + "{{ github.sha }}");
        assert.equal(step.with["persist-credentials"], false);
      }
      assert.doesNotMatch(Object.values(step.env ?? {}).join("\n"), /secrets\./u);
    }
  }
  const names = jobs.package.steps.map((step) => step.name ?? step.uses);
  const windowsPreflight = jobs.package.steps.findIndex(
    (step) => step.name === "Verify Windows installer process and file guards",
  );
  const prepareDesktop = names.indexOf("Prepare and compile only the desktop release");
  assert(windowsPreflight >= 0 && windowsPreflight < prepareDesktop);
  assert.equal(jobs.package.steps[windowsPreflight].if, "matrix.platform == 'win'");
  assert.equal(
    jobs.package.steps[windowsPreflight].run,
    "pwsh -NoProfile -File ./scripts/zcodium/test-windows-installer-preflight.ps1",
  );
  const preflight = await read("scripts/zcodium/test-windows-installer-preflight.ps1");
  const toolchain = preflight.indexOf("check-windows-build-tools.ps1");
  const restrictToken = preflight.indexOf("::RemoveDebugPrivilege()");
  const nativeTests = preflight.indexOf("node --test scripts/test/installer-process-helper.test.mjs");
  assert(toolchain >= 0 && toolchain < restrictToken && restrictToken < nativeTests);
  assert(names.indexOf("Package Windows EXE") < names.findIndex((name) => name?.startsWith("Collect")));
  assert(names.indexOf("Package Apple Silicon DMG") < names.findIndex((name) => name?.startsWith("Collect")));
  assert.doesNotMatch(await read(".github/workflows/desktop.yml"), /notarytool|stapler|REQUIRE_RELEASE_SIGNING|CSC_LINK/u);
});

test("release gate checks root and nested instruction paths without full repo enumeration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcodium-instruction-scan-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  await mkdir(join(dir, "nested"));
  for (const path of ["AGENTS.md", "nested/sUbAgEnTs.MD", "public.md"]) {
    await writeFile(join(dir, path), "fixture\n");
  }
  execFileSync("git", ["add", "-f", "--", "."], { cwd: dir });
  assert.deepEqual(await readTrackedLocalInstructionPaths(dir), ["AGENTS.md", "nested/sUbAgEnTs.MD"]);
  assert.deepEqual(await readTrackedLocalInstructionPaths(), []);
});

test("only a separate, checkout-free job can attest; public actions use full commit pins", async () => {
  const { jobs } = await workflow();
  assert.equal(jobs.attest.needs, "package");
  assert.deepEqual(jobs.attest.permissions, {
    contents: "read",
    "id-token": "write",
    attestations: "write",
  });
  assert(
    jobs.attest.steps.every((step) => !step.run && !step.uses.startsWith("actions/checkout@")),
  );
  const action = parse(await read(".github/actions/setup-workspace/action.yml"));
  const steps = [...Object.values(jobs).flatMap((job) => job.steps), ...action.runs.steps];
  for (const { uses, run } of steps) {
    if (uses && !uses.startsWith("./")) assert.match(uses, /^[^@]+@[0-9a-f]{40}$/u);
    assert(!run?.includes("$" + "{{ inputs."));
  }
  assert(action.runs.steps.some((step) => step.run?.includes("pnpm install --frozen-lockfile")));
});

test("the release gate binds the version to committed metadata, commit, stable release order and tool pins", async () => {
  const pkg = JSON.parse(await read("package.json"));
  const lock = JSON.parse(await read("package-lock.json"));
  const selected = {
    requestedVersion: pkg.version,
    sourceSha: "a".repeat(40),
    actualSha: "a".repeat(40),
    pkg,
    npmLock: lock,
    tracked: ["packages/some/surface.ts"],
  };
  validateReleaseRequest(selected);
  assert.throws(
    () => validateReleaseRequest({ ...selected, sourceSha: "b".repeat(40) }),
    /commit/u,
  );
  assert.throws(
    () => validateReleaseRequest({ ...selected, requestedVersion: pkg.version + "-beta.1" }),
    /version/u,
  );
  assert.throws(
    () => validateReleaseRequest({ ...selected, npmLock: { ...lock, version: "0.0.1" } }),
    /version/u,
  );
  assert.throws(
    () => validateReleaseRequest({ ...selected, tracked: ["packages/ui/AGENTS.md"] }),
    /instructions/u,
  );
  assert(isLocalInstructionPath("docs\\subagents.MD"));
  assert(!isLocalInstructionPath("packages/shared/src/userInstructions.ts"));
  const stable = (tag_name, flags = {}) => ({
    tag_name,
    draft: false,
    prerelease: false,
    ...flags,
  });
  validateReleaseOrder("4.1.0", [
    stable("v4.0.9"),
    stable("v9.0.0", { draft: true }),
    stable("v9.0.0-beta.1", { prerelease: true }),
  ]);
  for (const tag of ["v4.1.0", "v4.10.0", "v5.0.0"])
    assert.throws(() => validateReleaseOrder("4.1.0", [stable(tag)]), /not-newer/u);
  const mise = await read("mise.toml");
  assert.equal("pnpm@" + parseReleaseToolchain(mise, pkg).pnpmVersion, pkg.packageManager);
  assert.throws(
    () => parseReleaseToolchain(mise, { ...pkg, packageManager: "pnpm@0.0.1" }),
    /toolchain/u,
  );
  for (const [platform, arch, ext] of [
    ["win", "x64", "exe"],
    ["mac", "arm64", "dmg"],
  ]) {
    const asset = assetLayout(pkg.version, platform, arch);
    assert.equal(
      asset.installer,
      "ZCodium-" + pkg.version + "-" + platform + "-" + arch + "." + ext,
    );
    assert.equal(asset.manifest, asset.installer.replace(/\.[^.]+$/u, ".update.json"));
  }
  assert.throws(() => assetLayout(pkg.version, "linux", "x64"), /unsupported/u);
  assert.throws(() => assetLayout(pkg.version, "win", "arm64"), /unsupported/u);
  assert.throws(() => assetLayout(pkg.version, "mac", "x64"), /unsupported/u);
  assert.throws(() => assetLayout("../4.1.0", "win", "x64"), /unsupported/u);
});

// 源码门禁不能代替 hdiutil 和真机；防止更改发布脚本后跳过实际镜像校验。
test("official DMG builds only the installer entry and verifies the mounted delivery", async () => {
  const config = await read("packages/desktop/electron-builder.config.js");
  assert.match(config, /contents: useMacInstallerDmg[\s\S]*?path: macInstallerPath/u);
  const { jobs } = await workflow();
  const macPreflight = jobs.package.steps.findIndex((item) => item.name === "Check the Apple Silicon native toolchain");
  assert(macPreflight >= 0 && macPreflight < jobs.package.steps.findIndex((item) => item.name === "Prepare and compile only the desktop release"));
  assert.match(jobs.package.steps[macPreflight].run, /macos-installer\.mjs --preflight-compile/u);
  const step = jobs.package.steps.find((item) => item.name === "Package Apple Silicon DMG");
  assert.match(step.run, /node scripts\/zcodium\/macos-installer\.mjs .*\.dmg/u);
  const installer = await read("scripts/zcodium/macos-installer.mjs");
  assert.match(installer, /"attach",\s*"-readonly"/u);
  assert.match(installer, /sha256\(join\(payload, relative\)\).*sha256\(join\(original, relative\)\)/u);
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parse } from "yaml";
import { isLocalInstructionPath } from "../local-agent-instructions.mjs";
import {
  assetLayout,
  parseReleaseToolchain,
  validateReleaseOrder,
  readTrackedLocalInstructionPaths,
  validateReleaseRequest,
} from "../zcodium/desktop-release.mjs";

const read = (file) => readFile(new URL("../../" + file, import.meta.url), "utf8");

async function workflow() {
  return parse(await read(".github/workflows/desktop.yml"));
}

test("release workflow is owner-dispatched only and publishes no GitHub Release", async () => {
  const value = await workflow();
  assert.deepEqual(Object.keys(value.on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(value.on.workflow_dispatch.inputs), ["release_mode", "version", "source_sha"]);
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

test("packaging follows source checks, is Windows/macOS only, and secrets are limited to signing or notarization", async () => {
  const { jobs } = await workflow();
  assert.deepEqual(jobs.package.needs, ["prepare", "checks"]);
  assert.deepEqual(jobs.package.strategy.matrix.include, [
    { platform: "win", arch: "x64", image: "windows-2022" },
    { platform: "mac", arch: "arm64", image: "macos-15" },
  ]);
  const preflight = jobs.package.steps.findIndex((step) =>
    step.run?.includes("check-windows-build-tools.ps1"),
  );
  const setup = jobs.package.steps.findIndex((step) =>
    step.uses === "./.github/actions/setup-workspace",
  );
  assert(preflight > 0 && preflight < setup);
  assert.equal(jobs.package.steps[preflight].if, "matrix.platform == 'win'");
  assert.equal(jobs.package.steps[preflight].shell, "pwsh");
  assert.match(jobs.package.steps[preflight].run, /-Architecture \$env:ZCODE_TARGET_ARCH/u);
  const macPreflight = jobs.package.steps.findIndex((step) =>
    step.run?.includes("$(uname -m)"),
  );
  assert(macPreflight > 0 && macPreflight < setup);
  assert.equal(jobs.package.steps[macPreflight].if, "matrix.platform == 'mac'");
  assert.equal(jobs.package.steps[macPreflight].run, 'test "$(uname -m)" = arm64');
  assert.equal(jobs.checks.env.ELECTRON_SKIP_BINARY_DOWNLOAD, "1");
  for (const [job, jobSpec] of Object.entries(jobs)) {
    for (const step of jobSpec.steps) {
      if (step.uses?.startsWith("actions/checkout@")) {
        assert.equal(step.with.ref, "$" + "{{ github.sha }}");
        assert.equal(step.with["persist-credentials"], false);
      }
      const vars = Object.values(step.env ?? {}).join("\n");
      if (vars.includes("secrets.")) {
        assert.equal(job, "package");
        assert.match(step.name, /(?:sign|Notarize)/u);
        assert.match(step.if, /matrix\.platform/u);
      }
    }
  }
  const names = jobs.package.steps.map((step) => step.name ?? step.uses);
  assert(
    names.findIndex((n) => n?.startsWith("Notarize")) <
      names.findIndex((n) => n?.startsWith("Collect")),
  );
  assert.match(jobs.package.environment.name, /desktop-release-windows.*desktop-release-macos/u);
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
  assert.throws(() => assetLayout("4.1.0", "linux", "x64"), /unsupported/u);
  assert.throws(() => assetLayout("../4.1.0", "win", "x64"), /unsupported/u);
});

test("certificate-free trial is a manual, explicit mode and does not access signing credentials", async () => {
  const { on, jobs } = await workflow();
  const input = on.workflow_dispatch.inputs.release_mode;
  assert.equal(input.default, "signed");
  assert.deepEqual(input.options, ["signed", "trial"]);
  const steps = jobs.package.steps;
  const secretSteps = steps.filter((step) => Object.values(step.env ?? {}).some((v) => v.includes("secrets.")));
  assert.equal(secretSteps.length, 3);
  for (const step of secretSteps) assert.match(step.if, /release_mode == 'signed'/u);
  const trialSteps = steps.filter((step) => step.if?.includes("release_mode == 'trial'"));
  assert.equal(trialSteps.length, 2);
  for (const step of trialSteps) {
    assert.equal(step.env, undefined);
    assert.doesNotMatch(step.run, /notarytool|quitAndInstall|--publish always/u);
  }
  assert.match(trialSteps[0].run, /NotSigned/u);
  assert.match(trialSteps[1].run, /Signature=adhoc/u);
  assert.equal(assetLayout("4.1.0", "win", "arm64", "trial").installer, "ZCodium-Trial-4.1.0-win-arm64.exe");
  assert.throws(() => assetLayout("4.1.0", "win", "arm64", "unsigned"), /invalid-release-mode/u);
  const record = (tag_name, prerelease) => ({ tag_name, prerelease, draft: false });
  validateReleaseOrder("4.1.0", [record("v9.0.0", false), record("trial-v4.0.9", true)], "trial");
  validateReleaseOrder("4.1.0", [record("trial-v4.1.0", true)]);
  assert.throws(() => validateReleaseOrder("4.1.0", [record("trial-v4.1.0", true)], "trial"), /trial-versions/u);
});

test("release instruction scan tolerates the full-size checkout without reading its entire index", async () => {
  const paths = await readTrackedLocalInstructionPaths();
  assert.ok(paths.every(isLocalInstructionPath));
});

test("Git admission finds root and nested instruction files regardless of case", async (t) => {
  const base = process.env.ZCODIUM_VALIDATION_DIR;
  if (!base) {
    t.skip("requires a workspace-local ZCODIUM_VALIDATION_DIR");
    return;
  }
  const root = await realpath(resolve(import.meta.dirname, "../.."));
  const fixtureBase = await realpath(base);
  const child = relative(root, fixtureBase);
  assert.ok(child && !child.startsWith("..") && !isAbsolute(child));
  assert.equal(fixtureBase, resolve(base));
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) {
    assert.ok(!process.env[key]);
  }
  const cwd = await mkdtemp(resolve(fixtureBase, "release-admission-"));
  const git = (...args) => promisify(execFile)("git", args, { cwd });
  await git("init", "--quiet");
  await mkdir(resolve(cwd, "nested/deep"), { recursive: true });
  const excluded = ["AGENTS.MD", "SUBAGENTS.md", "nested/AgEnTs.md", "nested/deep/sUbAgEnTs.Md"];
  const ordinary = ["notes-about-agents.md", "nested/deep/SUBAGENTS.md.example"];
  const files = [...excluded, ...ordinary];
  for (const file of files) await writeFile(resolve(cwd, file), "synthetic fixture\n", { flag: "wx" });
  await git("add", "--force", "--", ...files);
  assert.deepEqual((await readTrackedLocalInstructionPaths(cwd)).sort(), excluded.sort());
});

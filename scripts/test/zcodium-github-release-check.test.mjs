import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import test from "node:test";
import { createUpdateManifest } from "../zcodium/create-update-manifest.mjs";
import { retainGitHubDownloadSafetyMark, verifyGitHubUpdateFile } from "../../packages/desktop/src/main/github-release-check/files.ts";
import {
  checkLatestGitHubRelease,
  isGitHubUpdateNetworkUrl,
  resolveGitHubUpdateTarget,
} from "../../packages/desktop/src/main/github-release-check/index.ts";

function release(tag = "v4.1.2", fields = {}) {
  return Response.json({ tag_name: tag, draft: false, prerelease: false, ...fields });
}

test("GitHub check only reads the fork's latest stable metadata and builds its own release URL", async () => {
  const result = await checkLatestGitHubRelease("4.0.0", async (url, init) => {
    assert.equal(url, "https://api.github.com/repos/No-ni/ZCodium/releases/latest");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.ok(init.signal instanceof AbortSignal);
    return release("v4.1.2", { html_url: "https://wrong.invalid/" });
  });
  assert.deepEqual(result, {
    kind: "available",
    version: "4.1.2",
    url: "https://github.com/No-ni/ZCodium/releases/tag/v4.1.2",
    title: "v4.1.2",
    markdown: "",
    asset: null,
  });
});

test("GitHub check distinguishes same/older version from no releases", async () => {
  for (const tag of ["v4.0.0", "v3.99.0"]) {
    assert.deepEqual(await checkLatestGitHubRelease("4.0.0", async () => release(tag)), {
      kind: "up-to-date",
    });
  }
  assert.deepEqual(
    await checkLatestGitHubRelease("4.0.0", async () => new Response(null, { status: 404 })),
    { kind: "not-published" },
  );
});

test("GitHub check rejects preview, drafts, unsafe tag, redirected responses and invalid app version", async () => {
  for (const response of [
    release("4.1.2-beta.1"),
    release("4.1.2", { prerelease: true }),
    release("4.1.2", { draft: true }),
    release("../other"),
    Response.redirect("https://wrong.invalid/"),
    new Response(null, { status: 429 }),
    Response.json(null),
  ]) {
    await assert.rejects(checkLatestGitHubRelease("4.0.0", async () => response));
  }
  let contacted = false;
  await assert.rejects(
    checkLatestGitHubRelease("not-a-version", async () => {
      contacted = true;
      return release();
    }),
  );
  assert.equal(contacted, false);
});

const spec = {
  version: "4.1.2",
  platform: "win",
  arch: "x64",
  name: "ZCodium-4.1.2-win-x64.exe",
  size: 12,
  sha512: Buffer.alloc(64, 23).toString("base64"),
};
const packageAsset = {
  name: spec.name,
  size: spec.size,
  state: "uploaded",
  browser_download_url: "https://wrong.invalid/fake.exe",
};
const manifestAsset = { name: "ZCodium-4.1.2-win-x64.update.json", size: 256, state: "uploaded" };
const base = "https://github.com/No-ni/ZCodium/releases/download/v4.1.2/";

function fakeFetch(manifest = spec, assets = [packageAsset, manifestAsset]) {
  const calls = [];
  return {
    calls,
    async fetch(url, options) {
      calls.push(url);
      assert.equal(options.credentials, "omit");
      if (calls.length === 1)
        return release("v4.1.2", {
          assets,
          name: "新版",
          body: "## 修复\n- 例子",
          published_at: "2026-11-29T08:00:00Z",
        });
      assert.equal(url, base + manifestAsset.name);
      assert.equal(options.redirect, "follow");
      return Response.json(manifest);
    },
  };
}

test("stable offer associates notes, manifest and a single Windows asset without requesting installer bytes", async () => {
  const { fetch, calls } = fakeFetch();
  const result = await checkLatestGitHubRelease(
    "4.1.1",
    fetch,
    resolveGitHubUpdateTarget("win32", "x64"),
  );
  assert.equal(result.title, "新版");
  assert.equal(result.markdown, "## 修复\n- 例子");
  assert.equal(result.publishedAt, "2026-11-29T08:00:00.000Z");
  assert.deepEqual(result.asset, {
    name: spec.name,
    url: base + spec.name,
    size: spec.size,
    sha512: spec.sha512,
  });
  assert.equal(calls.length, 2);
});

test("missing target or wrong architecture never falls back to another installer", async () => {
  for (const target of [
    resolveGitHubUpdateTarget("darwin", "arm64"),
    resolveGitHubUpdateTarget("win32", "arm64"),
  ]) {
    const { fetch, calls } = fakeFetch();
    assert.equal((await checkLatestGitHubRelease("4.1.1", fetch, target)).asset, null);
    assert.equal(calls.length, 1);
  }
  assert.equal(resolveGitHubUpdateTarget("linux", "x64"), null);
  assert.equal(resolveGitHubUpdateTarget("win32", "ia32"), null);
});

test("misbound manifest, malformed checksum and failed upload are release-page only", async () => {
  const target = resolveGitHubUpdateTarget("win32", "x64");
  for (const override of [
    { version: "4.1.1" },
    { arch: "arm64" },
    { platform: "mac" },
    { size: 13 },
    { name: "../../fake.exe" },
    { sha512: "not-a-checksum" },
    { sha512: "B".repeat(86) + "==" },
  ]) {
    const { fetch } = fakeFetch({ ...spec, ...override });
    const result = await checkLatestGitHubRelease("4.1.1", fetch, target);
    assert.equal(result.asset, null);
    assert.equal(result.title, "新版");
  }
  for (const assets of [
    [packageAsset],
    [packageAsset, { ...manifestAsset, state: "new" }],
    [packageAsset, packageAsset, manifestAsset],
  ]) {
    const { fetch, calls } = fakeFetch(spec, assets);
    assert.equal((await checkLatestGitHubRelease("4.1.1", fetch, target)).asset, null);
    assert.equal(calls.length, 1);
  }
});

test("bounded asset network policy excludes other repositories, unrelated GitHub routes and foreign redirect hops", () => {
  for (const url of [
    base + spec.name,
    base + manifestAsset.name,
    "https://release-assets.githubusercontent.com/github-production-release-asset/123/a?opaque=1",
  ]) {
    assert.equal(isGitHubUpdateNetworkUrl(url), true, url);
  }
  for (const url of [
    base + "different.exe",
    base + "ZCodium-4.1.1-win-x64.exe",
    base + "ZCodium-4.1.2-win-x64.exe?x=1",
    base.replace("No-ni", "other") + spec.name,
    base.replace("https:", "http:") + spec.name,
    "https://release-assets.githubusercontent.com/other",
    "https://evil.invalid/github-production-release-asset/1",
    "https://release-assets.githubusercontent.com@evil.invalid/github-production-release-asset/1",
    "https://api.github.com/repos/No-ni/ZCodium/releases",
    "https://z.ai/update.exe",
  ]) {
    assert.equal(isGitHubUpdateNetworkUrl(url), false, url);
  }
});

test("an oversized release response is rejected without using its notes or assets", async () => {
  await assert.rejects(
    checkLatestGitHubRelease("4.1.1", async () =>
      release("v4.1.2", { body: "x".repeat(1024 * 1024) }),
    ),
    /too-large/,
  );
});

test("macOS uses the exact architecture DMG and does not select a ZIP or Windows artifact", async () => {
  const name = "ZCodium-4.1.2-mac-arm64.dmg";
  const config = { ...spec, name, platform: "mac", arch: "arm64" };
  const assets = [
    packageAsset,
    manifestAsset,
    { name: name.replace(/dmg$/u, "zip"), size: spec.size, state: "uploaded" },
    { name: name.replace(/dmg$/u, "update.json"), size: 256, state: "uploaded" },
    { name, size: spec.size, state: "uploaded" },
  ];
  const calls = [];
  const result = await checkLatestGitHubRelease(
    "4.1.1",
    async (url) => {
      calls.push(url);
      return calls.length === 1 ? release("v4.1.2", { assets }) : Response.json(config);
    },
    resolveGitHubUpdateTarget("darwin", "arm64"),
  );
  assert.equal(calls[1], base + name.replace(/dmg$/u, "update.json"));
  assert.equal(result.asset?.url, base + name);
});

const trialList = "https://api.github.com/repos/No-ni/ZCodium/releases?per_page=20";
const trialBase = "https://github.com/No-ni/ZCodium/releases/download/trial-v4.1.2/";
const trialTag = (tag, fields = {}) => ({ tag_name: tag, prerelease: true, draft: false, ...fields });

for (const [host, platform, arch, ext] of [["win32", "win", "x64", "exe"], ["darwin", "mac", "arm64", "dmg"]]) {
  test("trial chooses only its own newest prerelease and exact " + host + " asset", async () => {
    const target = resolveGitHubUpdateTarget(host, arch, "trial");
    const stem = "ZCodium-Trial-4.1.2-" + platform + "-" + arch;
    const name = stem + "." + ext;
    const assets = [packageAsset, { name, state: "uploaded", size: spec.size }, {
      name: stem + ".update.json", state: "uploaded", size: 180,
    }];
    const calls = [];
    const fetchTrial = async (url, init) => {
      calls.push(url);
      if (url === trialList) {
        assert.equal(init.redirect, "error");
        return Response.json([
          trialTag("trial-v6.0.0", { draft: true }),
          trialTag("trial-v7.0.0", { prerelease: false }),
          trialTag("v9.0.0", { prerelease: false }),
          trialTag("v8.0.0-preview.1"),
          trialTag("trial-v4.1.1"),
          trialTag("trial-v4.1.2", { assets, body: "trial notes" }),
        ]);
      }
      return Response.json({ ...spec, platform, arch, name, distribution: "trial" });
    };
    const result = await checkLatestGitHubRelease("4.1.0", fetchTrial, target);
    assert.equal(result.version, "4.1.2");
    assert.equal(result.markdown, "trial notes");
    assert.equal(result.asset.url, trialBase + name);
    assert.deepEqual(calls, [trialList, trialBase + stem + ".update.json"]);
    assert.equal(isGitHubUpdateNetworkUrl(trialList), false);
    assert.equal(isGitHubUpdateNetworkUrl(trialBase + name), false);
    assert.equal(isGitHubUpdateNetworkUrl(trialBase + name, "trial"), true);
    assert.equal(isGitHubUpdateNetworkUrl(base + spec.name, "trial"), false);
  });
}

test("trial never falls back to stable or accepts an unmarked manifest", async () => {
  const target = resolveGitHubUpdateTarget("win32", "x64", "trial");
  const stableOnly = await checkLatestGitHubRelease("4.1.0", async () => Response.json([
    trialTag("v4.1.3", { prerelease: false }),
  ]), target);
  assert.deepEqual(stableOnly, { kind: "not-published" });
  const name = "ZCodium-Trial-4.1.2-win-x64.exe";
  const assets = [
    { name, state: "uploaded", size: spec.size },
    { name: name.replace(/exe$/u, "update.json"), state: "uploaded", size: 180 },
  ];
  const result = await checkLatestGitHubRelease("4.1.0", async (url) => url === trialList
    ? Response.json([trialTag("trial-v4.1.2", { assets })])
    : Response.json({ ...spec, name }), target);
  assert.equal(result.asset, null);
  await assert.rejects(checkLatestGitHubRelease("4.1.0", async () =>
    Response.json(trialTag("trial-v4.1.2")), resolveGitHubUpdateTarget("win32", "x64")), /invalid-release/u);
});

test("certificate-free installer file contract verifies real bytes and retains OS download marking", async (t) => {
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
  const dir = await mkdtemp(resolve(fixtureBase, "trial-update-file-"));
  const platform = process.platform === "darwin" ? "mac" : "win";
  const ext = platform === "mac" ? "dmg" : "exe";
  const file = resolve(dir, "ZCodium-Trial-4.1.2-" + platform + "-x64." + ext);
  try {
    await writeFile(file, "NOT EXECUTABLE - synthetic trial artifact");
    const manifest = await createUpdateManifest(file);
    assert.equal(manifest.distribution, "trial");
    const asset = { ...manifest, url: trialBase + manifest.name };
    assert.equal(await verifyGitHubUpdateFile(file, asset), true);
    if (process.platform === "win32" || process.platform === "darwin") {
      await retainGitHubDownloadSafetyMark(file, process.platform);
      assert.equal(await verifyGitHubUpdateFile(file, asset), true);
      if (process.platform === "win32") {
        assert.match(await readFile(file + ":Zone.Identifier", "utf8"), /^\[ZoneTransfer\]\r\nZoneId=3/u);
      }
    }
    await writeFile(file, Buffer.alloc(manifest.size));
    assert.equal(await verifyGitHubUpdateFile(file, asset), false);
    assert.equal(await verifyGitHubUpdateFile(file, { ...asset, name: "wrong.exe" }), false);
  } finally {
    if ((await realpath(dir)) === dir) {
      await unlink(file).catch((err) => { if (err.code !== "ENOENT") throw err; });
      await rmdir(dir);
    }
  }
});

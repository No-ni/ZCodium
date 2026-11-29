import assert from "node:assert/strict";
import test from "node:test";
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

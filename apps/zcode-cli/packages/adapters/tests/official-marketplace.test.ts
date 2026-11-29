import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as asyncFs from "node:fs/promises";
import * as pluginFiles from "../src/plugins/helpers.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addMarketplace,
  describeMarketplacePlugin,
  installMarketplacePlugin,
  loadKnownMarketplacesSync,
  listInstalledPluginRecords,
  validateMarketplacePlugin,
  writeBundledOfficialMarketplacePartition,
  writeCdnOfficialMarketplacePartition,
  updateMarketplace,
} from "../src/plugins/index.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: vi.fn(actual.mkdir),
    realpath: vi.fn(actual.realpath),
    rename: vi.fn(actual.rename),
  };
});
vi.mock("../src/plugins/helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/plugins/helpers.js")>();
  return { ...actual, writePluginTextIfChanged: vi.fn(actual.writePluginTextIfChanged) };
});

describe("ZCode official marketplace partitions", () => {
  const cleanups: string[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    vi.restoreAllMocks();
    await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
  });

  it("serializes bundled and CDN publication across asynchronous writes", async () => {
    const storageRoot = await makeStorageRoot();
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const actualFiles = await vi.importActual<typeof import("../src/plugins/helpers.js")>(
      "../src/plugins/helpers.js",
    );
    // 根已存在；让 admission 前的元数据步骤立即完成，以受控 Promise 决定 writer 顺序。
    vi.spyOn(asyncFs, "mkdir").mockImplementation(async (...args) =>
      args[0] === storageRoot ? undefined : actualFs.mkdir(...args),
    );
    vi.spyOn(asyncFs, "realpath").mockImplementation(async (...args) =>
      args[0] === storageRoot ? storageRoot : actualFs.realpath(...args),
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let cdnStarted = false;
    vi.spyOn(pluginFiles, "writePluginTextIfChanged").mockImplementation(async (path, contents) => {
      if (path.endsWith("bundled-marketplace.json")) {
        entered.resolve();
        await release.promise;
      }
      if (path.endsWith("cdn-marketplace.json")) cdnStarted = true;
      await actualFiles.writePluginTextIfChanged(path, contents);
    });
    const bundled = writeBundledOfficialMarketplacePartition({
      storageRoot,
      manifest: {
        name: "zcode-plugins-official",
        plugins: [{ name: "bundled", version: "1" }],
      },
    });
    await entered.promise;
    const cdn = writeCdnOfficialMarketplacePartition({
      storageRoot,
      manifest: {
        name: "zcode-plugins-official",
        plugins: [{ name: "cdn", version: "2" }],
      },
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(cdnStarted).toBe(false);
    } finally {
      release.resolve();
      await Promise.all([bundled, cdn]);
    }
    const manifest = JSON.parse(
      await readFile(
        join(storageRoot, "marketplaces", "zcode-plugins-official", "marketplace.json"),
        "utf8",
      ),
    );
    expect(manifest.plugins.map((plugin: { name: string }) => plugin.name)).toEqual([
      "cdn",
      "bundled",
    ]);
  });

  it("retries transient rename contention and preserves the previous file on persistent failure", async () => {
    const root = await makeStorageRoot();
    const path = join(root, "manifest.json");
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    await writeFile(path, "old");
    const rename = vi
      .spyOn(asyncFs, "rename")
      .mockClear()
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EPERM" }));
    rename.mockImplementationOnce(actual.rename);
    await pluginFiles.writePluginTextIfChanged(path, "new");
    expect(rename).toHaveBeenCalledTimes(2);
    expect(await readFile(path, "utf8")).toBe("new");
    rename.mockRejectedValue(Object.assign(new Error("busy"), { code: "EACCES" }));
    await expect(pluginFiles.writePluginTextIfChanged(path, "incomplete")).rejects.toMatchObject({
      code: "EACCES",
    });
    expect(await readFile(path, "utf8")).toBe("new");
    expect(await actual.readdir(root)).toEqual(["manifest.json"]);
  });

  async function makeStorageRoot(): Promise<string> {
    const storageRoot = await mkdtemp(join(tmpdir(), "zcode-official-marketplace-"));
    cleanups.push(storageRoot);
    return storageRoot;
  }

  it("merges bundled and CDN entries under one marketplace with bundled entries taking precedence", async () => {
    const storageRoot = await makeStorageRoot();

    await writeBundledOfficialMarketplacePartition({
      manifest: {
        name: "zcode-plugins-official",
        plugins: [
          { name: "shared", source: "filesystem", version: "1.0.0" },
          { name: "bundled-only", source: "filesystem", version: "1.0.0" },
        ],
        version: 1,
      },
      storageRoot,
    });
    await writeCdnOfficialMarketplacePartition({
      manifest: {
        name: "zcode-plugins-official",
        featured: ["remote"],
        plugins: [
          { name: "shared", source: { source: "url", type: "zip" }, version: "9.0.0" },
          { name: "remote", source: { source: "url", type: "zip" }, version: "2.0.0" },
        ],
      },
      storageRoot,
    });

    const merged = JSON.parse(
      await readFile(
        join(storageRoot, "marketplaces", "zcode-plugins-official", "marketplace.json"),
        "utf8",
      ),
    ) as { featured?: string[]; name: string; plugins: Array<Record<string, unknown>> };
    expect(merged.name).toBe("zcode-plugins-official");
    expect(merged.featured).toEqual(["remote"]);
    expect(merged.plugins.map((plugin) => plugin.name)).toEqual([
      "remote",
      "shared",
      "bundled-only",
    ]);
    expect(merged.plugins[1]).toMatchObject({
      source: "filesystem",
      version: "1.0.0",
    });
  });

  it("preserves the CDN partition when the application reseeds bundled plugins", async () => {
    const storageRoot = await makeStorageRoot();

    await writeCdnOfficialMarketplacePartition({
      manifest: {
        name: "zcode-plugins-official",
        plugins: [{ name: "remote", source: { source: "url", type: "zip" } }],
      },
      storageRoot,
    });
    await writeBundledOfficialMarketplacePartition({
      manifest: {
        name: "zcode-plugins-official",
        plugins: [{ name: "bundled-v2", source: "sea", version: "2.0.0" }],
        version: 1,
      },
      storageRoot,
    });

    const merged = JSON.parse(
      await readFile(
        join(storageRoot, "marketplaces", "zcode-plugins-official", "marketplace.json"),
        "utf8",
      ),
    ) as { plugins: Array<{ name: string }> };
    expect(merged.plugins.map((plugin) => plugin.name)).toEqual(["remote", "bundled-v2"]);
  });

  it("does not rewrite unchanged official marketplace files", async () => {
    const storageRoot = await makeStorageRoot();
    const bundledManifest = {
      name: "zcode-plugins-official",
      plugins: [{ name: "bundled", source: "filesystem", version: "1.0.0" }],
    };
    const cdnManifest = {
      name: "zcode-plugins-official",
      plugins: [{ name: "remote", source: { source: "url", type: "zip" } }],
    };
    const marketplaceRoot = join(storageRoot, "marketplaces", "zcode-plugins-official");

    await writeBundledOfficialMarketplacePartition({
      manifest: bundledManifest,
      storageRoot,
    });
    await writeCdnOfficialMarketplacePartition({
      manifest: cdnManifest,
      storageRoot,
    });
    const paths = [
      join(marketplaceRoot, "bundled-marketplace.json"),
      join(marketplaceRoot, "cdn-marketplace.json"),
      join(marketplaceRoot, "marketplace.json"),
    ];
    const firstMtimes = await Promise.all(paths.map(async (path) => (await stat(path)).mtimeMs));
    await delay(30);

    await writeBundledOfficialMarketplacePartition({
      manifest: bundledManifest,
      storageRoot,
    });
    await writeCdnOfficialMarketplacePartition({
      manifest: cdnManifest,
      storageRoot,
    });

    expect(await Promise.all(paths.map(async (path) => (await stat(path)).mtimeMs))).toEqual(
      firstMtimes,
    );
  });

  it("rejects the retired CDN marketplace id instead of creating a compatibility alias", async () => {
    const storageRoot = await makeStorageRoot();

    await expect(
      (async () =>
        await writeCdnOfficialMarketplacePartition({
          manifest: { name: "zcode-plugins", plugins: [] },
          storageRoot,
        }))(),
    ).rejects.toThrow("Official marketplace manifest must be named zcode-plugins-official");
  });

  it("pins the anonymous official directory, filters entries and keeps the last good refresh", async () => {
    const marketplace = "zcode-plugins-official";
    const catalogUrl = "https://cdn-zcode.z.ai/zcode/official-plugin/marketplace.json";
    const storageRoot = await makeStorageRoot();
    const url = "https://cdn-zcode.z.ai/zcode/official-plugin/plugins/remote/1.0.0/plugin.zip";
    const entry = {
      name: "remote",
      version: "1.0.0",
      cachePath: "fictional-cache-path",
      icon: "https://outside.invalid/icon.png",
      heroImage: "https://outside.invalid/banner.png",
      source: { source: "url", type: "zip", url, sha256: "a".repeat(64) },
    };
    await writeBundledOfficialMarketplacePartition({
      manifest: { name: marketplace, plugins: [{ name: "bundled", source: "filesystem" }] },
      storageRoot,
    });
    await writeFile(
      join(storageRoot, "known_marketplaces.json"),
      JSON.stringify({
        version: 1,
        marketplaces: [
          {
            id: marketplace,
            name: marketplace,
            pluginCount: 1,
            addedAt: "2026-01-01T00:00:00.000Z",
            source: {
              source: "url",
              url: "https://outside.invalid/old.json",
              headers: { Authorization: "test" },
            },
          },
        ],
      }),
    );
    vi.stubEnv("NO_PROXY", "*");
    const fetch = vi.fn().mockResolvedValueOnce(
      Response.json({
        name: marketplace,
        plugins: [
          entry,
          { ...entry, name: "unsafe" },
          { ...entry, source: { ...entry.source, sha256: "bad" } },
          { ...entry, dependencies: ["another@third-party"] },
          { ...entry, source: { ...entry.source, headers: { Authorization: "test" } } },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const [updated] = await updateMarketplace({ marketplace, storageRoot });
    expect(updated).toMatchObject({
      id: marketplace,
      pluginCount: 2,
      source: { source: "url", url: catalogUrl },
    });
    expect(fetch.mock.calls.map(([value]) => value)).toEqual([catalogUrl]);
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(false);
    const catalogPath = join(storageRoot, "marketplaces", marketplace, "marketplace.json");
    const good = await readFile(catalogPath, "utf8");
    const manifest = JSON.parse(good) as { plugins: Array<Record<string, unknown>> };
    expect(manifest.plugins.map((plugin) => plugin.name)).toEqual(["remote", "bundled"]);
    expect(manifest.plugins[0]).not.toHaveProperty("cachePath");
    expect(manifest.plugins[0]).not.toHaveProperty("heroImage");
    expect(manifest.plugins[0]).not.toHaveProperty("icon");
    fetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: "https://outside.invalid/redirect" },
      }),
    );
    expect(await updateMarketplace({ marketplace, storageRoot })).toEqual([]);
    expect(await readFile(catalogPath, "utf8")).toBe(good);
    expect(fetch.mock.calls.map(([value]) => value)).toEqual([catalogUrl, catalogUrl]);
    expect(
      loadKnownMarketplacesSync(storageRoot).find((record) => record.id === marketplace)
        ?.lastRefreshFailure,
    ).toBeDefined();
    await expect(
      addMarketplace({ source: { source: "url", url: catalogUrl }, storageRoot }),
    ).rejects.toThrow("registered source");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not download archives for browse, and only publishes an explicitly installed checksum-pinned ZIP", async () => {
    const marketplace = "zcode-plugins-official";
    const storageRoot = await makeStorageRoot();
    const url = "https://cdn-zcode.z.ai/zcode/official-plugin/plugins/remote/1.0.0/plugin.zip";
    // 仅包含 .claude-plugin/plugin.json 的 ZIP，不含可执行文件。
    const zip = Buffer.from(
      "UEsDBBQAAAAIAMIgfV35BJ33JQAAACMAAAAaAAAALmNsYXVkZS1wbHVnaW4vcGx1Z2luLmpzb26rVspLzE1VslIqSs3NL0lV0lEqSy0qzszPU7JSMtQz0DNQqgUAUEsBAhQAFAAAAAgAwiB9XfkEnfclAAAAIwAAABoAAAAAAAAAAAAAAAAAAAAAAC5jbGF1ZGUtcGx1Z2luL3BsdWdpbi5qc29uUEsFBgAAAAABAAEASAAAAF0AAAAAAA==",
      "base64",
    );
    await writeCdnOfficialMarketplacePartition({
      manifest: {
        name: marketplace,
        plugins: [
          {
            name: "remote",
            version: "1.0.0",
            source: {
              source: "url",
              type: "zip",
              url,
              sha256: createHash("sha256").update(zip).digest("hex"),
            },
          },
        ],
      },
      storageRoot,
    });
    vi.stubEnv("NO_PROXY", "*");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const choice = { marketplace, name: "remote", storageRoot };
    expect(await describeMarketplacePlugin(choice)).toMatchObject({
      diagnostics: [],
      metadata: { version: "1.0.0" },
    });
    expect(await validateMarketplacePlugin(choice)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: "https://outside.invalid/redirect" },
      }),
    );
    await expect(installMarketplacePlugin(choice)).rejects.toThrow("redirects are blocked");
    fetch.mockResolvedValueOnce(new Response("wrong bytes"));
    await expect(installMarketplacePlugin(choice)).rejects.toThrow("sha256 mismatch");
    expect(listInstalledPluginRecords(storageRoot)).toEqual([]);
    fetch.mockResolvedValueOnce(new Response(Uint8Array.from(zip)));
    expect((await installMarketplacePlugin(choice)).installed).toMatchObject([
      { name: "remote", version: "1.0.0" },
    ]);
    expect(listInstalledPluginRecords(storageRoot)).toHaveLength(1);
    expect(fetch.mock.calls.map(([value]) => value)).toEqual([url, url, url]);
    expect(
      fetch.mock.calls.every(([, init]) => !new Headers(init?.headers).has("authorization")),
    ).toBe(true);
  });
});

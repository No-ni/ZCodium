// 只通过 fake LoadedPlugin.materials 提供目录内容，不读真实插件目录或用户下载缓存；
// 本文件不连接、也不 spawn 任何 MCP server。
import { describe, expect, it } from "vitest";
import {
  loadPluginStaticToolCatalogs,
  resolvePluginMcpServers,
} from "../src/plugins/mcp.js";
import type { LoadedPlugin } from "../src/plugins/types.js";

const baseCatalog = {
  plugin: "documents",
  version: "0.2.10",
  server: "documents",
  tools: [
    {
      name: "open_document",
      description: "Open a document",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    {
      name: "list_documents",
      description: "List documents",
      inputSchema: { type: "object", properties: {} },
      _meta: { ui: { visibility: ["app"] } },
    },
  ],
};

function loadedPlugin(overrides: Partial<LoadedPlugin> = {}): LoadedPlugin {
  const manifest: LoadedPlugin["manifest"] = {
    name: "documents",
    version: "0.2.10",
  };
  Object.assign(manifest, overrides.manifest);
  return {
    id: "documents@zcode-plugins-official",
    manifest,
    manifestPath: "/plugin/.zcode-plugin/plugin.json",
    marketplace: "zcode-plugins-official",
    rootPath: "/plugin",
    source: "official",
    materials: {
      json: async () => baseCatalog,
    } as unknown as LoadedPlugin["materials"],
    ...overrides,
  };
}

describe("static tool catalog for official document plugins", () => {
  it("attaches an on-demand catalog only for the exact official plugin and version", async () => {
    const loaded = loadedPlugin();
    const catalogs = await loadPluginStaticToolCatalogs(loaded);
    expect(catalogs.documents?.key).toContain("documents@zcode-plugins-official@0.2.10");
    expect(catalogs.documents?.tools.map((tool) => tool.toolName)).toEqual([
      "open_document",
      "list_documents",
    ]);
    expect(catalogs.documents?.tools[0]?.serverName).toBe("plugin:documents:documents");
    expect(catalogs.documents?.tools[0]?.visibility).toEqual(["model", "app"]);
    expect(catalogs.documents?.tools[1]?.visibility).toEqual(["app"]);

    const servers = resolvePluginMcpServers({
      dataPath: "/plugin/data",
      definitions: { documents: { type: "stdio", command: "node", args: ["server.mjs"] } },
      diagnostics: [],
      env: {},
      loaded,
      options: {},
      staticToolCatalogs: catalogs,
      workingDirectory: "/workspace",
    });
    const config = servers["plugin:documents:documents"];
    expect(config.activation).toBe("on-demand");
    expect(config.staticToolCatalog?.tools).toHaveLength(2);
  });

  it("keeps eager behavior for version mismatch, wrong server or non-official plugins", async () => {
    const versionMismatch = await loadPluginStaticToolCatalogs(
      loadedPlugin({ materials: { json: async () => ({ ...baseCatalog, version: "0.2.9" }) } as never }),
    );
    expect(versionMismatch).toEqual({});

    const wrongServer = await loadPluginStaticToolCatalogs(
      loadedPlugin({ materials: { json: async () => ({ ...baseCatalog, server: "pdf" }) } as never }),
    );
    expect(wrongServer).toEqual({});

    const thirdParty = await loadPluginStaticToolCatalogs(
      loadedPlugin({
        id: "documents@third-party",
        marketplace: "third-party",
        manifest: { name: "documents", version: "0.2.10" },
      }),
    );
    expect(thirdParty).toEqual({});
  });

  it("does not attach a catalog to a non-stdio server or without a valid catalog", () => {
    const loaded = loadedPlugin();
    const servers = resolvePluginMcpServers({
      dataPath: "/plugin/data",
      definitions: { documents: { type: "http", url: "https://example.test/mcp" } },
      diagnostics: [],
      env: {},
      loaded,
      options: {},
      staticToolCatalogs: {
        documents: {
          key: "key",
          tools: [
            {
              serverName: "plugin:documents:documents",
              toolName: "open_document",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      },
      workingDirectory: "/workspace",
    });
    expect(servers["plugin:documents:documents"].activation).toBeUndefined();
    expect(servers["plugin:documents:documents"].staticToolCatalog).toBeUndefined();
  });
});

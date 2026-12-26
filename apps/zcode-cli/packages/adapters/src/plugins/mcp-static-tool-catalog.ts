import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpCatalogToolDescriptor, McpStaticToolCatalog } from "@zcode/contracts";
import { ZCODE_OFFICIAL_PLUGIN_MARKETPLACE } from "@zcode/contracts";
import { normalizeMcpToolDescriptor } from "../mcp/descriptor.js";
import { isRecord, rethrowPluginMaterialInterrupt } from "./helpers.js";
import type { LoadedPlugin } from "./types.js";

const STATIC_TOOL_CATALOG_FILE = "tool-catalog.json";
const OFFICIAL_DOCUMENT_PLUGIN_NAMES = new Set(["documents", "pdf", "presentations", "spreadsheets"]);

/** 只有官方文档插件的目录能参与按需启动；不可用时保留原 eager 策略。 */
export async function readPluginStaticToolCatalogs(
  loaded: LoadedPlugin,
  toNamespacedServerName: (loaded: LoadedPlugin, serverName: string) => string,
  watched?: Set<string>,
): Promise<Record<string, McpStaticToolCatalog>> {
  if (
    loaded.marketplace !== ZCODE_OFFICIAL_PLUGIN_MARKETPLACE ||
    !OFFICIAL_DOCUMENT_PLUGIN_NAMES.has(loaded.manifest.name)
  )
    return {};
  const version = loaded.manifest.version;
  if (!version) return {};
  const path = join(loaded.rootPath, STATIC_TOOL_CATALOG_FILE);
  watched?.add(path);
  let parsed: unknown;
  try {
    parsed = loaded.materials
      ? await loaded.materials.json(path)
      : JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    rethrowPluginMaterialInterrupt(error);
    return {};
  }
  return parsePluginStaticToolCatalogs(parsed, loaded, version, toNamespacedServerName);
}

/** 目录结构校验；任何不匹配都整份丢弃，不能猜造工具或部分采用旧版本定义。 */
function parsePluginStaticToolCatalogs(
  value: unknown,
  loaded: LoadedPlugin,
  version: string,
  toNamespacedServerName: (loaded: LoadedPlugin, serverName: string) => string,
): Record<string, McpStaticToolCatalog> {
  if (!isRecord(value)) return {};
  if (value.plugin !== loaded.manifest.name || value.version !== version) return {};
  const server = value.server;
  // server 必须就是该官方插件自己的 MCP key；不能拿同市场另一个插件的目录顶替。
  if (typeof server !== "string" || server !== loaded.manifest.name) return {};
  if (!Array.isArray(value.tools)) return {};

  const namespacedServer = toNamespacedServerName(loaded, server);
  const seen = new Set<string>();
  const tools: McpCatalogToolDescriptor[] = [];
  for (const entry of value.tools) {
    if (!isRecord(entry) || typeof entry.name !== "string" || entry.name.length === 0) return {};
    if (seen.has(entry.name)) return {};
    seen.add(entry.name);
    if (!isRecord(entry.inputSchema)) return {};
    const descriptor = normalizeMcpToolDescriptor(namespacedServer, entry);
    tools.push({
      serverName: namespacedServer,
      toolName: descriptor.toolName,
      ...(descriptor.name ? { name: descriptor.name } : {}),
      ...(descriptor.description ? { description: descriptor.description } : {}),
      inputSchema: descriptor.inputSchema,
      ...(descriptor.outputSchema ? { outputSchema: descriptor.outputSchema } : {}),
      ...(typeof descriptor.alwaysLoad === "boolean" ? { alwaysLoad: descriptor.alwaysLoad } : {}),
      ...(descriptor.searchHint ? { searchHint: descriptor.searchHint } : {}),
      ...(descriptor.visibility ? { visibility: [...descriptor.visibility] } : {}),
    });
  }

  // 从归一化后的目录派生配置身份，不读取或校验归档声明的摘要。
  const digest = createHash("sha256")
    .update(JSON.stringify({ plugin: loaded.id, version, server, tools }))
    .digest("hex");
  return {
    [server]: {
      key: `${loaded.id}@${version}:${server}:${digest}`,
      tools,
    },
  };
}

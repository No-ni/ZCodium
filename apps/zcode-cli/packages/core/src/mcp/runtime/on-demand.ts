import type {
  McpConnectOptions,
  McpServerConfig,
  McpServerToolSnapshot,
  McpToolDefinition,
} from "@zcode/contracts";

/** Live 空列表也是真实事实；借用端口不能靠静态发现获得启动权限。 */
export function projectMcpStaticTools(
  config: McpServerConfig | undefined,
  row: McpServerToolSnapshot | undefined,
  borrowed?: boolean,
): McpToolDefinition[] {
  if (
    !borrowed &&
    config?.activation === "on-demand" &&
    config.staticToolCatalog &&
    (row === undefined || row.status.status !== "untrusted") &&
    row?.tools === undefined
  )
    return config.staticToolCatalog.tools.map((tool) => ({ ...tool, catalogOnly: true }));
  return [];
}

/** 常规首载只推迟已由宿主装配静态目录的 server。 */
export function deferredMcpServers(servers: Record<string, McpServerConfig>): string[] {
  return Object.entries(servers)
    .filter(([, config]) => config.activation === "on-demand" && config.staticToolCatalog)
    .map(([name]) => name);
}

/** 首次启动和失败后单次重连采用原配置；等待、信任检查和 live 复核仍归会话。 */
export function mcpOnDemandConnectOptions(
  options: McpConnectOptions,
  signal: AbortSignal | undefined,
  revalidate: boolean,
): McpConnectOptions {
  const connectSignal = signal && options.signal
    ? AbortSignal.any([options.signal, signal])
    : (signal ?? options.signal);
  return {
    ...options,
    ...(revalidate ? { revalidate: true } : {}),
    ...(connectSignal ? { signal: connectSignal } : {}),
  };
}

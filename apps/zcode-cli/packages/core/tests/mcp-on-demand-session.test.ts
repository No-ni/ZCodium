import type {
  McpCatalogToolDescriptor,
  McpConnectionSnapshot,
  McpPort,
  McpServerConfig,
  McpServerStatus,
  McpServerToolSnapshot,
} from "@zcode/contracts";
import { describe, expect, it, vi } from "vitest";
import { createBorrowedSubagentMcpAccess } from "../src/subagent/borrowed-mcp-port.js";
import { createMcpSession } from "../src/mcp/runtime/session.js";

const serverName = "plugin:documents:documents";

const staticTool: McpCatalogToolDescriptor = {
  serverName,
  toolName: "open_document",
  name: "mcp__plugin_documents_documents__open_document",
  description: "Open a document",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
  visibility: ["model", "app"],
};

const config: McpServerConfig = {
  type: "stdio",
  command: "node",
  args: ["server.mjs"],
  activation: "on-demand",
  staticToolCatalog: { key: "documents@0.2.10:documents:digest", tools: [staticTool] },
};

const liveTool: McpCatalogToolDescriptor = {
  ...staticTool,
  description: "Live open_document",
};

function status(kind: McpServerStatus["status"]): McpServerStatus {
  return { status: kind, transport: "stdio", toolCount: 1, updatedAt: "now" };
}

function createPort(initial: Record<string, McpServerToolSnapshot> = {}) {
  let snapshot = initial;
  let connected = false;
  const connect = (): McpServerStatus => {
    connected = true;
    snapshot = {
      [serverName]: {
        status: status("connected"),
        tools: [liveTool],
        toolsVersion: "1",
      },
    };
    return status("connected");
  };
  const port = {
    connectConfiguredServers: vi.fn(
      async (
        _servers: Record<string, McpServerConfig>,
        _options?: { deferredServerNames?: readonly string[] },
      ): Promise<McpConnectionSnapshot> => ({ statuses: {}, tools: [] }),
    ),
    connectServer: vi.fn(async (): Promise<McpServerStatus> => connect()),
    disconnectServer: vi.fn(async () => undefined),
    getToolSnapshot: () => snapshot,
    listTools: vi.fn(async () => []),
    status: vi.fn(async () => ({})),
    waitForServer: vi.fn(async (_name: string, options?: { reconnect?: boolean }) => {
      if (options?.reconnect && !connected) connect();
      return { timedOut: false };
    }),
    callTool: vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] })),
    close: vi.fn(async () => undefined),
  } as unknown as McpPort;
  return { port, connect, setSnapshot: (next: Record<string, McpServerToolSnapshot>) => { snapshot = next; } };
}

function createSession(port: McpPort, servers: Record<string, McpServerConfig>) {
  return createMcpSession({
    port,
    configuration: { enabled: true, servers },
    connectOptions: {},
    trackStartup: (promise) => promise,
  });
}

describe("MCP on-demand session", () => {
  it("keeps cold discovery from the static catalog without connecting", async () => {
    const { port } = createPort();
    const session = createSession(port, { [serverName]: config });

    await session.start();

    expect(port.connectConfiguredServers).toHaveBeenCalledWith(
      { [serverName]: config },
      expect.objectContaining({ deferredServerNames: [serverName] }),
    );
    expect(port.connectServer).not.toHaveBeenCalled();
    const view = session.read();
    expect(view.tools).toHaveLength(1);
    expect(view.tools[0]).toMatchObject({
      serverName,
      toolName: "open_document",
      catalogOnly: true,
      description: "Open a document",
    });
  });

  it("connects on the first resolve and then uses the live descriptor", async () => {
    const fixture = createPort();
    const session = createSession(fixture.port, { [serverName]: config });
    await session.start();
    const resolved = await session.resolve(staticTool);

    expect(fixture.port.connectServer).toHaveBeenCalledWith(
      serverName,
      config,
      expect.anything(),
    );
    expect("descriptor" in resolved && resolved.descriptor.description).toBe("Live open_document");
    fixture.connect();
    expect(session.read().tools[0]).toMatchObject({
      toolName: "open_document",
      description: "Live open_document",
    });
  });

  it("revalidates an already failed on-demand server before the next execution", async () => {
    const fixture = createPort({
      [serverName]: { status: status("failed") },
    });
    // 真实 adapter 对 failed 记录不会因普通 connectServer 重试；这里让 waitForServer 只消费
    // 当前快照，验证 core 在失败后显式传 revalidate，而不是依赖等待路径。
    fixture.port.waitForServer = vi.fn(async () => ({ timedOut: false }));
    const session = createSession(fixture.port, { [serverName]: config });
    await session.start();

    const resolved = await session.resolve(staticTool);

    expect(fixture.port.connectServer).toHaveBeenCalledWith(
      serverName,
      config,
      expect.objectContaining({ revalidate: true }),
    );
    expect("descriptor" in resolved && resolved.descriptor.description).toBe("Live open_document");
  });

  it("does not project a catalog for disabled or untrusted servers", async () => {
    const disabled = createSession(createPort().port, {
      [serverName]: { ...config, enabled: false },
    });
    await disabled.start();
    expect(disabled.read().tools).toEqual([]);

    const untrusted = createSession(createPort({
      [serverName]: { status: status("untrusted") },
    }).port, { [serverName]: config });
    await untrusted.start();
    expect(untrusted.read().tools).toEqual([]);
  });

  it("keeps discovery after an idle release or a failed start, and retries on the next resolve", async () => {
    const failed = createSession(createPort({
      [serverName]: { status: status("disconnected") },
    }).port, { [serverName]: config });
    await failed.start();
    expect(failed.read().tools).toHaveLength(1);
    expect((await failed.resolve(staticTool)).descriptor?.toolName).toBe("open_document");
  });

  it("does not project static catalogs for borrowed sessions after the parent lease is released", async () => {
    const parent = createPort();
    parent.connect();
    const access = createBorrowedSubagentMcpAccess(parent.port, {
      statuses: { [serverName]: status("connected") },
      tools: [liveTool],
    });
    const borrowedConnect = vi.spyOn(access.port, "connectServer");
    const session = createMcpSession({
      port: access.port,
      borrowed: true,
      configuration: { enabled: true, servers: { [serverName]: config } },
      connectOptions: {},
      trackStartup: (promise) => promise,
    });

    await session.start();
    expect(session.read().tools).toHaveLength(1);
    parent.setSnapshot({});
    expect(session.read().tools).toEqual([]);
    expect(borrowedConnect).not.toHaveBeenCalled();
  });
});

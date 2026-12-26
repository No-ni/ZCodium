// 本文件只使用注入的 fake adapter：不解析官方插件、不读用户 plugin cache/profile，
// 也不启动任何真实 MCP 子进程。测试进程的 vitest worker argv/execArgv 因此不会
// 被带进子进程；真实 stdio 启动参数属于 official-plugin-runtime 的独立测试边界。
import type {
  McpCatalogToolDescriptor,
  McpConnectOptions,
  McpPort,
  McpServerConfig,
  McpServerStatus,
  McpToolDescriptor,
} from "@zcode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpConnectionPool } from "../src/mcp/pool.js";

const tool: McpToolDescriptor = {
  serverName: "plugin:documents:documents",
  toolName: "open_document",
  name: "mcp__plugin_documents_documents__open_document",
  description: "open",
  inputSchema: { type: "object", properties: {} },
  visibility: ["model", "app"],
};

function onDemandConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    type: "stdio",
    command: "fixture",
    isolation: "workspace",
    activation: "on-demand",
    staticToolCatalog: {
      key: "documents@0.2.10:documents:digest",
      tools: [tool as McpCatalogToolDescriptor],
    },
    ...overrides,
  } as McpServerConfig;
}

function connectedStatus(): McpServerStatus {
  return {
    status: "connected",
    toolCount: 1,
    transport: "stdio",
    updatedAt: new Date(0).toISOString(),
  };
}

function createDocumentAdapter(
  options: {
    blocking?: () => boolean;
    callGate?: Promise<void>;
    /** caller signal 中止时本次等待立即返回当前快照，共享任务继续（真实 adapter 的形状）。 */
    callerSignalSettlesEarly?: boolean;
    connectFailures?: number;
    connectGate?: Promise<void>;
    subscribeFailure?: boolean;
  } = {},
) {
  let connected = false;
  let failed = false;
  let connectFailures = options.connectFailures ?? 0;
  let sharedConnect: Promise<McpServerStatus> | undefined;
  const runConnect = async (): Promise<McpServerStatus> => {
    await options.connectGate;
    if (connectFailures > 0) {
      connectFailures--;
      failed = true;
      throw new Error("connect failed");
    }
    connected = true;
    failed = false;
    return connectedStatus();
  };
  const adapter = {
    callTool: vi.fn(async () => {
      await options.callGate;
      return { content: [{ type: "text" as const, text: "ok" }] };
    }),
    close: vi.fn(async () => {
      connected = false;
      failed = false;
    }),
    connectServer: vi.fn(
      async (_name: string, _config: McpServerConfig, callOptions?: McpConnectOptions) => {
        const shared = options.callerSignalSettlesEarly
          ? (sharedConnect ??= runConnect())
          : runConnect();
        const signal = options.callerSignalSettlesEarly ? callOptions?.signal : undefined;
        if (!signal) return await shared;
        return await new Promise<McpServerStatus>((resolve) => {
          let settled = false;
          const finish = (status: McpServerStatus) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve(status);
          };
          const onAbort = () => finish({ ...connectedStatus(), status: "connecting" });
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
          void shared.then(
            (status) => finish(status),
            () => finish({ ...connectedStatus(), status: "failed" }),
          );
        });
      },
    ),
    disconnectServer: vi.fn(async () => ({ ...connectedStatus(), status: "disconnected" })),
    getToolSnapshot: () =>
      connected
        ? {
            "plugin:documents:documents": {
              status: connectedStatus(),
              tools: [tool],
              toolsVersion: "1",
            },
          }
        : failed
          ? {
              "plugin:documents:documents": {
                status: { ...connectedStatus(), status: "failed" as const },
                tools: [],
              },
            }
          : {},
    hasIdleBlockingWork: () => options.blocking?.() ?? false,
    listTools: vi.fn(async () => (connected ? [tool] : [])),
    readResource: vi.fn(async () => ({ contents: [] })),
    status: vi.fn(async () =>
      connected ? { "plugin:documents:documents": connectedStatus() } : {},
    ),
    subscribeResource: vi.fn(async () => {
      if (options.subscribeFailure) throw new Error("subscribe failed");
    }),
    unsubscribeResource: vi.fn(async () => undefined),
    waitForServer: vi.fn(async () => {
      // 模拟 adapter 的共享启动任务：池观察同一任务收口，caller 取消不会提前结束它。
      if (options.callerSignalSettlesEarly) {
        await sharedConnect?.then(
          () => undefined,
          () => undefined,
        );
      } else {
        await options.connectGate;
      }
      return { timedOut: false };
    }),
  } as unknown as McpPort;
  return adapter;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("MCP on-demand document server", () => {
  it("registers deferred configuration without starting the server", async () => {
    const createAdapter = vi.fn(() => createDocumentAdapter());
    const pool = createMcpConnectionPool({ createAdapter, idleGraceMs: 0 });
    const lease = pool.acquireLease();
    const servers = { "plugin:documents:documents": onDemandConfig() };

    await lease.connectConfiguredServers(servers, {
      deferredServerNames: ["plugin:documents:documents"],
      workingDirectory: "/workspace",
    });

    expect(createAdapter).not.toHaveBeenCalled();
    expect(lease.getToolSnapshot()).toEqual({});
    expect(await lease.status()).toEqual({});
    await lease.close();
    await pool.close();
  });

  it("starts once on the first wait and shares concurrent activation", async () => {
    const gate = Promise.withResolvers<void>();
    const createAdapter = vi.fn(() => createDocumentAdapter({ connectGate: gate.promise }));
    const pool = createMcpConnectionPool({ createAdapter, idleGraceMs: 0 });
    const lease = pool.acquireLease();
    const servers = { "plugin:documents:documents": onDemandConfig() };

    await lease.connectConfiguredServers(servers, {
      deferredServerNames: ["plugin:documents:documents"],
      workingDirectory: "/workspace",
    });
    const waits = [
      lease.waitForServer!("plugin:documents:documents", { timeoutMs: 1_000, reconnect: true }),
      lease.waitForServer!("plugin:documents:documents", { timeoutMs: 1_000, reconnect: true }),
    ];
    gate.resolve();

    expect(await Promise.all(waits)).toEqual([{ timedOut: false }, { timedOut: false }]);
    expect(createAdapter).toHaveBeenCalledTimes(1);
    // pool 复用同一个 pool entry，后续调用不再连；adapter 连接一次。
    expect(lease.getToolSnapshot()["plugin:documents:documents"]?.status.status).toBe("connected");
    await lease.close();
    await pool.close();
  });

  it("revalidates a failed connection before the next resource request", async () => {
    const createAdapter = vi.fn(() => createDocumentAdapter({ connectFailures: 1 }));
    const pool = createMcpConnectionPool({ createAdapter, idleGraceMs: 0 });
    const lease = pool.acquireLease();
    const servers = { "plugin:documents:documents": onDemandConfig() };

    await lease.connectConfiguredServers(servers, {
      deferredServerNames: ["plugin:documents:documents"],
      workingDirectory: "/workspace",
    });
    await expect(
      lease.waitForServer!("plugin:documents:documents", { timeoutMs: 1_000, reconnect: true }),
    ).rejects.toThrow("connect failed");

    // 失败记录仍在 pool 中；资源读取必须显式 revalidate，而不是直接打到死连接。
    await lease.readResource!({
      serverName: "plugin:documents:documents",
      uri: "ui://documents/panel.html",
    });
    const adapter = createAdapter.mock.results[0]!.value;
    expect(adapter.connectServer).toHaveBeenCalledTimes(2);
    expect(adapter.connectServer.mock.calls[1]?.[2]).toMatchObject({ revalidate: true });
    await lease.close();
    await pool.close();
  });

  it("closes an idle connection after five minutes and reconnects transparently", async () => {
    vi.useFakeTimers();
    const createAdapter = vi.fn(() => createDocumentAdapter());
    const pool = createMcpConnectionPool({ createAdapter, idleGraceMs: 0 });
    const lease = pool.acquireLease();
    const servers = { "plugin:documents:documents": onDemandConfig() };

    await lease.connectConfiguredServers(servers, {
      deferredServerNames: ["plugin:documents:documents"],
      workingDirectory: "/workspace",
    });
    await lease.waitForServer!("plugin:documents:documents", {
      timeoutMs: 1_000,
      reconnect: true,
    });
    const adapter = createAdapter.mock.results[0]!.value;
    expect(createAdapter.mock.results[0]!.value.connectServer).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(adapter.close).toHaveBeenCalledTimes(1);
    expect(lease.getToolSnapshot()).toEqual({});

    await lease.callTool({
      serverName: "plugin:documents:documents",
      toolName: "open_document",
    });
    // 同一个 lease 重新按配置启动；目录与配置仍保留。
    expect(
      createAdapter.mock.results.reduce(
        (sum, result) => sum + result.value.connectServer.mock.calls.length,
        0,
      ),
    ).toBe(2);
    await lease.close();
    await pool.close();
  });

  it("keeps an active subscription and inflight call from being reclaimed", async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const createAdapter = vi.fn(() => createDocumentAdapter({ callGate: gate.promise }));
    const pool = createMcpConnectionPool({ createAdapter, idleGraceMs: 0 });
    const lease = pool.acquireLease();
    const servers = { "plugin:documents:documents": onDemandConfig() };

    await lease.connectConfiguredServers(servers, {
      deferredServerNames: ["plugin:documents:documents"],
      workingDirectory: "/workspace",
    });
    await lease.waitForServer!("plugin:documents:documents", {
      timeoutMs: 1_000,
      reconnect: true,
    });
    const adapter = createAdapter.mock.results[0]!.value;
    await lease.subscribeResource!({
      serverName: "plugin:documents:documents",
      uri: "ui://documents/panel.html",
      subscriberKey: "session|1",
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(adapter.close).not.toHaveBeenCalled();

    await lease.unsubscribeResource!({
      serverName: "plugin:documents:documents",
      uri: "ui://documents/panel.html",
      subscriberKey: "session|1",
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(adapter.close).toHaveBeenCalledTimes(1);

    // 重新连接后 inflight 调用同样受保护。
    await lease.waitForServer!("plugin:documents:documents", {
      timeoutMs: 1_000,
      reconnect: true,
    });
    const call = lease.callTool({
      serverName: "plugin:documents:documents",
      toolName: "open_document",
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(adapter.close).toHaveBeenCalledTimes(1);
    gate.resolve();
    await call;
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(
      createAdapter.mock.results.reduce(
        (sum, result) => sum + result.value.close.mock.calls.length,
        0,
      ),
    ).toBe(2);
    await lease.close();
    await pool.close();
  });

  it("releases only the idle lease while another session keeps the shared connection", async () => {
    vi.useFakeTimers();
    const createAdapter = vi.fn(() => createDocumentAdapter());
    const pool = createMcpConnectionPool({ createAdapter, idleGraceMs: 0 });
    const a = pool.acquireLease({ leaseId: "a" });
    const b = pool.acquireLease({ leaseId: "b" });
    const servers = { "plugin:documents:documents": onDemandConfig() };
    const options = {
      deferredServerNames: ["plugin:documents:documents"],
      workingDirectory: "/workspace",
    };

    await a.connectConfiguredServers(servers, options);
    await b.connectConfiguredServers(servers, options);
    await a.waitForServer!("plugin:documents:documents", { timeoutMs: 1_000, reconnect: true });
    await b.waitForServer!("plugin:documents:documents", { timeoutMs: 1_000, reconnect: true });
    // B 持有一个资源订阅：A 空闲释放后连接仍归 B。
    await b.subscribeResource!({
      serverName: "plugin:documents:documents",
      uri: "ui://documents/panel.html",
      subscriberKey: "b|1",
    });
    const adapter = createAdapter.mock.results[0]!.value;
    expect(createAdapter).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(adapter.close).not.toHaveBeenCalled();
    expect(a.getToolSnapshot()).toEqual({});
    expect(b.getToolSnapshot()["plugin:documents:documents"]?.status.status).toBe("connected");

    await b.unsubscribeResource!({
      serverName: "plugin:documents:documents",
      uri: "ui://documents/panel.html",
      subscriberKey: "b|1",
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(adapter.close).toHaveBeenCalledTimes(1);
    await a.close();
    await b.close();
    await pool.close();
  });

  it("does not retain a failed resource subscription as an idle blocker", async () => {
    vi.useFakeTimers();
    const createAdapter = vi.fn(() => createDocumentAdapter({ subscribeFailure: true }));
    const pool = createMcpConnectionPool({ createAdapter, idleGraceMs: 0 });
    const lease = pool.acquireLease();
    await lease.connectConfiguredServers(
      { "plugin:documents:documents": onDemandConfig() },
      { deferredServerNames: ["plugin:documents:documents"] },
    );
    await expect(
      lease.subscribeResource!({
        serverName: "plugin:documents:documents",
        uri: "ui://documents/panel.html",
        subscriberKey: "session|failed",
      }),
    ).rejects.toThrow("subscribe failed");

    expect(lease.hasIdleBlockingWork?.()).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(createAdapter.mock.results[0]!.value.close).toHaveBeenCalledTimes(1);
    await lease.close();
    await pool.close();
  });

  it("arms idle release while authorization is pending", async () => {
    vi.useFakeTimers();
    let currentStatus: McpServerStatus = { ...connectedStatus(), status: "connecting" };
    const adapter = createDocumentAdapter();
    adapter.connectServer = vi.fn(async () => currentStatus);
    adapter.getToolSnapshot = () => ({
      "plugin:documents:documents": { status: currentStatus },
    });
    const pool = createMcpConnectionPool({ createAdapter: () => adapter, idleGraceMs: 0 });
    const lease = pool.acquireLease();
    await lease.connectConfiguredServers(
      { "plugin:documents:documents": onDemandConfig() },
      { deferredServerNames: ["plugin:documents:documents"] },
    );
    await lease.waitForServer!("plugin:documents:documents", {
      timeoutMs: 1_000,
      reconnect: true,
    });
    currentStatus = connectedStatus();

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(adapter.close).toHaveBeenCalledTimes(1);
    await lease.close();
    await pool.close();
  });

  it("keeps the shared handshake after the first caller cancels and reclaims the late success", async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const createAdapter = vi.fn(() =>
      createDocumentAdapter({ callerSignalSettlesEarly: true, connectGate: gate.promise }),
    );
    const pool = createMcpConnectionPool({
      createAdapter,
      idleGraceMs: 0,
      onDemandIdleMs: 60_000,
    });
    const lease = pool.acquireLease();
    const serverName = "plugin:documents:documents";
    await lease.connectConfiguredServers(
      { [serverName]: onDemandConfig() },
      { deferredServerNames: [serverName] },
    );

    const controller = new AbortController();
    const firstCall = lease.callTool(
      { serverName, toolName: "open_document" },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort(new Error("caller cancelled"));
    await expect(firstCall).rejects.toThrow("caller cancelled");
    const adapter = createAdapter.mock.results[0]!.value;
    expect(createAdapter).toHaveBeenCalledTimes(1);
    expect(adapter.connectServer).toHaveBeenCalledTimes(1);
    // caller 取消只结束本次 wait；共享握手仍是驻留工作，CLI 不能按空闲退出。
    expect(pool.hasIdleBlockingWork()).toBe(true);

    // 另一个 caller 在共享握手仍进行时进入：复用同一 entry/任务，不新建 adapter 或连接任务。
    await lease.callTool({ serverName, toolName: "open_document" });
    expect(createAdapter).toHaveBeenCalledTimes(1);
    expect(adapter.connectServer).toHaveBeenCalledTimes(1);

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.hasIdleBlockingWork()).toBe(false);

    await vi.advanceTimersByTimeAsync(60_001);
    expect(adapter.close).toHaveBeenCalledTimes(1);
    await lease.close();
    await pool.close();
  });

  it("arms idle release for a late success after a cancelled resource request", async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const createAdapter = vi.fn(() =>
      createDocumentAdapter({ callerSignalSettlesEarly: true, connectGate: gate.promise }),
    );
    const pool = createMcpConnectionPool({
      createAdapter,
      idleGraceMs: 0,
      onDemandIdleMs: 60_000,
    });
    const lease = pool.acquireLease();
    const serverName = "plugin:documents:documents";
    await lease.connectConfiguredServers(
      { [serverName]: onDemandConfig() },
      { deferredServerNames: [serverName] },
    );

    const controller = new AbortController();
    const read = lease.readResource!(
      { serverName, uri: "ui://documents/panel.html" },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort(new Error("resource cancelled"));
    await expect(read).rejects.toThrow("resource cancelled");
    const adapter = createAdapter.mock.results[0]!.value;
    // 本次资源请求没有进入 withActivity；资源本身不能执行。
    expect(adapter.readResource).not.toHaveBeenCalled();

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(adapter.close).toHaveBeenCalledTimes(1);
    await lease.close();
    await pool.close();
  });

  it("releases a failed late handshake after idle and reconnects on the next call", async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    let adapterCount = 0;
    const createAdapter = vi.fn(() => {
      adapterCount += 1;
      // 只让首个 adapter 失败；重连时 gate 已经 resolve，新 adapter 必须直接成功。
      return createDocumentAdapter({
        callerSignalSettlesEarly: true,
        connectGate: gate.promise,
        connectFailures: adapterCount === 1 ? 1 : 0,
      });
    });
    const pool = createMcpConnectionPool({
      createAdapter,
      idleGraceMs: 0,
      onDemandIdleMs: 60_000,
    });
    const lease = pool.acquireLease();
    const serverName = "plugin:documents:documents";
    await lease.connectConfiguredServers(
      { [serverName]: onDemandConfig() },
      { deferredServerNames: [serverName] },
    );

    const controller = new AbortController();
    const firstCall = lease.callTool(
      { serverName, toolName: "open_document" },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort(new Error("caller cancelled"));
    await expect(firstCall).rejects.toThrow("caller cancelled");
    const firstAdapter = createAdapter.mock.results[0]!.value;
    expect(pool.hasIdleBlockingWork()).toBe(true);

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.hasIdleBlockingWork()).toBe(false);

    // 失败同样由共享任务 settle 挂上 idle 计时，failed entry 不会无限留在池里。
    await vi.advanceTimersByTimeAsync(60_001);
    expect(firstAdapter.close).toHaveBeenCalledTimes(1);

    await lease.callTool({ serverName, toolName: "open_document" });
    expect(createAdapter).toHaveBeenCalledTimes(2);
    const secondAdapter = createAdapter.mock.results[1]!.value;
    expect(secondAdapter.connectServer).toHaveBeenCalledTimes(1);
    await lease.close();
    await pool.close();
  });

  it("keeps connecting protection when the shared-task observer window times out", async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const adapter = createDocumentAdapter({
      callerSignalSettlesEarly: true,
      connectGate: gate.promise,
    });
    let observations = 0;
    adapter.waitForServer = vi.fn(async () => {
      observations++;
      // 第一个观察窗口到期时共享任务仍在连接；下一次观察继续等它收口。
      if (observations === 1) return { timedOut: true };
      await gate.promise;
      return { timedOut: false };
    });
    const createAdapter = vi.fn(() => adapter);
    const pool = createMcpConnectionPool({
      createAdapter,
      idleGraceMs: 0,
      onDemandIdleMs: 60_000,
    });
    const lease = pool.acquireLease();
    const serverName = "plugin:documents:documents";
    await lease.connectConfiguredServers(
      { [serverName]: onDemandConfig() },
      { deferredServerNames: [serverName] },
    );

    const controller = new AbortController();
    const firstCall = lease.callTool(
      { serverName, toolName: "open_document" },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort(new Error("caller cancelled"));
    await expect(firstCall).rejects.toThrow("caller cancelled");
    // 另一个 caller 的短活动会先挂上 idle 计时；观察窗口超时不能把它当成 settle。
    await lease.callTool({ serverName, toolName: "open_document" });

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(observations).toBeGreaterThanOrEqual(2);
    expect(adapter.close).not.toHaveBeenCalled();
    expect(pool.hasIdleBlockingWork()).toBe(true);

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.hasIdleBlockingWork()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(adapter.close).toHaveBeenCalledTimes(1);
    await lease.close();
    await pool.close();
  });

  it("does not let an old generation observer refresh the new entry idle window", async () => {
    vi.useFakeTimers();
    const gate1 = Promise.withResolvers<void>();
    const gate2 = Promise.withResolvers<void>();
    let adapterCount = 0;
    const createAdapter = vi.fn(() => {
      adapterCount += 1;
      return createDocumentAdapter({
        callerSignalSettlesEarly: true,
        connectGate: adapterCount === 1 ? gate1.promise : gate2.promise,
      });
    });
    const pool = createMcpConnectionPool({
      createAdapter,
      idleGraceMs: 0,
      onDemandIdleMs: 60_000,
    });
    const lease = pool.acquireLease();
    const serverName = "plugin:documents:documents";
    const deferred = { deferredServerNames: [serverName], workingDirectory: "/workspace" };
    await lease.connectConfiguredServers(
      { [serverName]: onDemandConfig({ command: "fixture-v1" }) },
      deferred,
    );

    const controller = new AbortController();
    const firstCall = lease.callTool(
      { serverName, toolName: "open_document" },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort(new Error("caller cancelled"));
    await expect(firstCall).rejects.toThrow("caller cancelled");

    // 配置换代：旧 entry 被释放，新 caller 在新 generation 上启动连接。
    await lease.connectConfiguredServers(
      { [serverName]: onDemandConfig({ command: "fixture-v2" }) },
      deferred,
    );
    const secondCall = lease.callTool({ serverName, toolName: "open_document" });
    gate2.resolve();
    await secondCall;
    expect(createAdapter).toHaveBeenCalledTimes(2);
    const secondAdapter = createAdapter.mock.results[1]!.value;

    await vi.advanceTimersByTimeAsync(59_999);
    expect(secondAdapter.close).not.toHaveBeenCalled();
    // 旧 observer 此时才收口；它只能结束旧 entry 的 pending，不能刷新新 entry 的 idle 窗口。
    gate1.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(secondAdapter.close).toHaveBeenCalledTimes(1);
    await lease.close();
    await pool.close();
  });

  it("does not reclaim a cancelled activation while authorization is pending", async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const serverName = "plugin:documents:documents";
    let currentStatus: McpServerStatus = {
      ...connectedStatus(),
      status: "connecting",
      authorization: {
        type: "oauth_authorization_code",
        authorizationUrl: "https://auth.example.test/authorize",
        startedAt: new Date(0).toISOString(),
      },
    };
    const adapter = createDocumentAdapter();
    adapter.connectServer = vi.fn(async () => {
      await gate.promise;
      return currentStatus;
    });
    adapter.getToolSnapshot = () => ({ [serverName]: { status: currentStatus } });
    const pool = createMcpConnectionPool({
      createAdapter: () => adapter,
      idleGraceMs: 0,
      onDemandIdleMs: 60_000,
    });
    const lease = pool.acquireLease();
    await lease.connectConfiguredServers(
      { [serverName]: onDemandConfig() },
      { deferredServerNames: [serverName] },
    );

    const controller = new AbortController();
    const firstCall = lease.callTool(
      { serverName, toolName: "open_document" },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort(new Error("caller cancelled"));
    await expect(firstCall).rejects.toThrow("caller cancelled");

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_001);
    // 授权链接未解决前 idleCheck 必须续期，不能关闭仍需用户交互的连接。
    expect(adapter.close).not.toHaveBeenCalled();

    currentStatus = connectedStatus();
    await vi.advanceTimersByTimeAsync(60_001);
    expect(adapter.close).toHaveBeenCalledTimes(1);
    await lease.close();
    await pool.close();
  });

  it("does not extend the idle window on an unchanged configuration reload", async () => {
    vi.useFakeTimers();
    const createAdapter = vi.fn(() => createDocumentAdapter());
    const pool = createMcpConnectionPool({ createAdapter, idleGraceMs: 0 });
    const lease = pool.acquireLease();
    const servers = { "plugin:documents:documents": onDemandConfig() };
    const options = { deferredServerNames: ["plugin:documents:documents"] };
    await lease.connectConfiguredServers(servers, options);
    await lease.waitForServer!("plugin:documents:documents", {
      timeoutMs: 1_000,
      reconnect: true,
    });
    const adapter = createAdapter.mock.results[0]!.value;

    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await lease.connectConfiguredServers(servers, options);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(adapter.close).toHaveBeenCalledTimes(1);
    await lease.close();
    await pool.close();
  });

  it("settles inflight activity if a server is reconfigured as eager", async () => {
    const gate = Promise.withResolvers<void>();
    const createAdapter = vi.fn(() => createDocumentAdapter({ callGate: gate.promise }));
    const pool = createMcpConnectionPool({ createAdapter, idleGraceMs: 0 });
    const lease = pool.acquireLease();
    const serverName = "plugin:documents:documents";
    await lease.connectConfiguredServers(
      { [serverName]: onDemandConfig() },
      { deferredServerNames: [serverName] },
    );
    await lease.waitForServer!(serverName, { timeoutMs: 1_000, reconnect: true });
    const call = lease.callTool({ serverName, toolName: "open_document" });
    await Promise.resolve();
    await lease.connectConfiguredServers({
      [serverName]: onDemandConfig({ activation: undefined, staticToolCatalog: undefined }),
    });
    expect(lease.hasIdleBlockingWork?.()).toBe(true);
    gate.resolve();
    await call;
    expect(lease.hasIdleBlockingWork?.()).toBe(false);
    await lease.close();
    await pool.close();
  });

  it("reports pending interaction as idle-blocking but not an idle connected server", async () => {
    const blocking = { value: false };
    const adapter = createDocumentAdapter({ blocking: () => blocking.value });
    const pool = createMcpConnectionPool({
      createAdapter: () => adapter,
      idleGraceMs: 0,
    });
    const lease = pool.acquireLease();
    await lease.connectServer("plugin:documents:documents", onDemandConfig());

    expect(pool.hasIdleBlockingWork()).toBe(false);
    blocking.value = true;
    expect(pool.hasIdleBlockingWork()).toBe(true);
    expect(lease.hasIdleBlockingWork?.()).toBe(true);
    blocking.value = false;
    await lease.close();
    await pool.close();
  });
});

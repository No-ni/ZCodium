import type {
  Logger,
  McpConnectOptions,
  McpPort,
  McpServerConfig,
  McpWaitForServerOptions,
} from "@zcode/contracts";

const DEFAULT_ON_DEMAND_IDLE_MS = 5 * 60_000;

type Activity = { inflight: number; lastActivity: number; timer?: ReturnType<typeof setTimeout> };

export interface McpOnDemandLeaseLifecycle {
  begin(serverName: string): void;
  clear(serverName: string): void;
  clearAll(): void;
  end(serverName: string): void;
  hasBlockingWork(serverNames: Iterable<string>): boolean;
  touch(serverName: string): void;
  withActivity<T>(serverName: string, work: () => Promise<T>): Promise<T>;
}

export function createMcpOnDemandLeaseLifecycle(options: {
  idleMs?: number;
  isClosed(): boolean;
  isOnDemand(serverName: string): boolean;
  getEntry(serverName: string): McpPort | undefined;
  getConnectionContext(serverName: string):
    | {
        mcpConnectionId: string;
        mcpIsolation: "session" | "workspace";
        sessionId?: string;
        workspaceKey?: string;
      }
    | undefined;
  /** 该 server 是否仍有 adapter 连接任务；adapter 状态快照可能尚未发布 connecting。 */
  hasPendingConnect?(serverName: string): boolean;
  hasSubscriptions(serverName: string): boolean;
  leaseId: string;
  logger?: Logger;
  release(serverName: string): void;
  sessionId?: string;
}): McpOnDemandLeaseLifecycle {
  const idleMs = options.idleMs ?? DEFAULT_ON_DEMAND_IDLE_MS;
  const activityByServer = new Map<string, Activity>();

  const scheduleIdleCheck = (serverName: string): void => {
    if (options.isClosed() || !options.isOnDemand(serverName)) return;
    const activity = activityByServer.get(serverName);
    if (!activity || !options.getEntry(serverName)) return;
    if (activity.timer) clearTimeout(activity.timer);
    const delay = Math.max(0, idleMs - (Date.now() - activity.lastActivity));
    activity.timer = setTimeout(() => {
      activity.timer = undefined;
      checkIdle(serverName);
    }, delay);
    activity.timer.unref?.();
  };

  const checkIdle = (serverName: string): void => {
    if (options.isClosed()) return;
    const entry = options.getEntry(serverName);
    const activity = activityByServer.get(serverName);
    if (!entry || !activity) return;
    const status = entry.getToolSnapshot()[serverName]?.status;
    if (
      activity.inflight > 0 ||
      options.hasSubscriptions(serverName) ||
      options.hasPendingConnect?.(serverName) ||
      status?.authorization ||
      status?.status === "connecting" ||
      entry.hasIdleBlockingWork?.()
    ) {
      activity.lastActivity = Date.now();
      scheduleIdleCheck(serverName);
      return;
    }
    const connectionContext = options.getConnectionContext(serverName);
    options.logger?.info("MCP on-demand connection released after idle", {
      ...connectionContext,
      event: "mcp.pool.on_demand.idle",
      mcpLeaseId: options.leaseId,
      mcpServerName: serverName,
      idleMs,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    });
    options.release(serverName);
  };

  const updateActivity = (serverName: string, inflightDelta: number): void => {
    const existing = activityByServer.get(serverName);
    if (!existing && !options.isOnDemand(serverName)) return;
    const activity = existing ?? {
      inflight: 0,
      lastActivity: Date.now(),
    };
    activity.inflight = Math.max(0, activity.inflight + inflightDelta);
    activity.lastActivity = Date.now();
    activityByServer.set(serverName, activity);
    scheduleIdleCheck(serverName);
  };

  return {
    begin(serverName) {
      updateActivity(serverName, 1);
    },
    clear(serverName) {
      const activity = activityByServer.get(serverName);
      if (activity?.timer) clearTimeout(activity.timer);
      activityByServer.delete(serverName);
    },
    clearAll() {
      for (const serverName of activityByServer.keys()) this.clear(serverName);
    },
    end(serverName) {
      if (!activityByServer.has(serverName)) return;
      updateActivity(serverName, -1);
    },
    hasBlockingWork(serverNames) {
      for (const serverName of serverNames) {
        const entry = options.getEntry(serverName);
        const status = entry?.getToolSnapshot()[serverName]?.status;
        if (
          (activityByServer.get(serverName)?.inflight ?? 0) > 0 ||
          options.hasSubscriptions(serverName) ||
          options.hasPendingConnect?.(serverName) ||
          status?.authorization ||
          status?.status === "connecting" ||
          entry?.hasIdleBlockingWork?.()
        )
          return true;
      }
      return false;
    },
    touch(serverName) {
      updateActivity(serverName, 0);
    },
    async withActivity<T>(serverName: string, work: () => Promise<T>): Promise<T> {
      this.begin(serverName);
      try {
        return await work();
      } finally {
        this.end(serverName);
      }
    },
  };
}

export function hasMcpOnDemandCatalog(
  config: McpServerConfig | undefined,
): config is McpServerConfig {
  return config?.activation === "on-demand" && config.staticToolCatalog !== undefined;
}

/**
 * 观察 adapter 的共享启动任务直到收口。caller 取消/授权链接发布只会提前结束 caller 等待，
 * 不能据此当作任务已 settle；观察窗口超时也只说明仍在运行，必须继续观察。
 */
export async function observeMcpSharedConnect(options: {
  adapter: Pick<McpPort, "waitForServer">;
  fallback: Promise<unknown>;
  isCurrent(): boolean;
  serverName: string;
  timeoutMs: number;
}): Promise<void> {
  const waitForServer = options.adapter.waitForServer;
  if (!waitForServer) {
    await options.fallback.catch(() => undefined);
    return;
  }
  for (;;) {
    const observed = await waitForServer
      .call(options.adapter, options.serverName, {
        reconnect: false,
        timeoutMs: options.timeoutMs,
      })
      .catch(() => undefined);
    if (!observed?.timedOut || !options.isCurrent()) return;
  }
}

/** 按需准入借用租约事实和原 acquire，不持有连接或配置表。 */
export function createMcpOnDemandAdmission(options: {
  isClosed(): boolean;
  configured(serverName: string): McpServerConfig | undefined;
  entry(
    serverName: string,
  ): { adapter: Pick<McpPort, "getToolSnapshot">; config: McpServerConfig } | undefined;
  callerSignal(signal: AbortSignal): AbortSignal;
  acquire(
    serverName: string,
    config: McpServerConfig,
    connectOptions: McpConnectOptions,
  ): Promise<unknown>;
  connectionKey(
    serverName: string,
    config: McpServerConfig,
    connectOptions: McpConnectOptions,
  ): string;
}) {
  let configuredConnectOptions: McpConnectOptions = {};
  const isOnDemand = (serverName: string) =>
    hasMcpOnDemandCatalog(options.configured(serverName) ?? options.entry(serverName)?.config);

  /** 资源请求不走 Core 的模型执行准入。只对本租约登记过的按需配置启动或 revalidate。 */
  async function ensure(serverName: string, signal?: AbortSignal): Promise<void> {
    if (options.isClosed()) return;
    const entry = options.entry(serverName);
    if (entry) {
      const config = options.configured(serverName);
      if (!config || config.enabled === false || !hasMcpOnDemandCatalog(config)) return;
      // 连接中、待授权或未信任的记录保持原样；失败记录才需要显式 revalidate。
      const status = entry.adapter.getToolSnapshot()[serverName]?.status;
      if (
        status &&
        status.status !== "connected" &&
        status.status !== "connecting" &&
        status.status !== "untrusted" &&
        status.status !== "disabled" &&
        !status.authorization
      )
        await options.acquire(serverName, config, {
          ...configuredConnectOptions,
          revalidate: true,
          ...(signal ? { signal: options.callerSignal(signal) } : {}),
        });
      return;
    }
    const config = options.configured(serverName);
    if (!config || config.enabled === false || !hasMcpOnDemandCatalog(config))
      throw new Error(`MCP server is not leased by this session: ${serverName}`);
    await options.acquire(serverName, config, {
      ...configuredConnectOptions,
      ...(signal ? { signal: options.callerSignal(signal) } : {}),
    });
  }

  return {
    isOnDemand,
    ensure,
    configure(connectOptions: McpConnectOptions): ReadonlySet<string> {
      // 复用本批 workspace 身份，不继承批量调用的取消信号。
      configuredConnectOptions = { ...connectOptions };
      delete configuredConnectOptions.signal;
      return new Set(connectOptions.deferredServerNames ?? []);
    },
    shouldReplace(serverName: string, config: McpServerConfig, key: string): boolean {
      // 同配置重载不刷新由真实活动维护的空闲窗口。
      return key !== options.connectionKey(serverName, config, configuredConnectOptions);
    },
    activateForWait(serverName: string, waitOptions: McpWaitForServerOptions) {
      // ToolSearch 等不传 reconnect 的观察不能启动连接。
      if (!waitOptions.reconnect || !isOnDemand(serverName)) return undefined;
      return waitForMcpServerActivation(waitOptions.timeoutMs, () =>
        ensure(serverName, waitOptions.signal),
      );
    },
  };
}

async function waitForMcpServerActivation(
  timeoutMs: number,
  ensure: () => Promise<void>,
): Promise<{ timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([ensure().then(() => "ready" as const), timeout]);
    return { timedOut: result === "timeout" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

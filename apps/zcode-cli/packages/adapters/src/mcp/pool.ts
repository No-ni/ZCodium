import { mcpConfigKey } from "@zcode/contracts";
import type {
  Logger,
  McpCallToolOptions,
  McpCallToolRequest,
  McpConnectOptions,
  McpConnectionSnapshot,
  McpPort,
  McpReadResourceRequest,
  McpReadResourceResult,
  McpServerConfig,
  McpServerStatus,
  McpServerToolSnapshot,
  McpToolCallResult,
  McpToolDescriptor,
  McpWaitForServerOptions,
} from "@zcode/contracts";
import { randomUUID } from "node:crypto";
import type { McpTelemetryTracker } from "./telemetry.js";
import {
  createMcpOnDemandAdmission,
  createMcpOnDemandLeaseLifecycle,
  hasMcpOnDemandCatalog,
  observeMcpSharedConnect,
} from "./pool-on-demand.js";
import { createMcpLeaseSubscriptionRegistry } from "./pool-subscriptions.js";

const DEFAULT_IDLE_GRACE_MS = 30_000;
// 单次观察窗口覆盖连接超时、恢复退避和授权事务的已知上限；超时只续观察，不当作 settle。
const CONNECT_TASK_OBSERVE_WINDOW_MS = 5 * 60_000;

export interface CreateMcpAdapterForPoolInput {
  connectionContext: McpConnectionContext;
  config: McpServerConfig;
  serverName: string;
  workingDirectory?: string;
  workspaceKey?: string;
}

export interface McpConnectionContext {
  mcpConnectionId: string;
  mcpIsolation: "session" | "workspace";
  sessionId?: string;
  workspaceKey?: string;
}

export interface McpConnectionPoolOptions {
  createAdapter(input: CreateMcpAdapterForPoolInput): McpPort;
  idleGraceMs?: number;
  /** 按需文档 server 连续无调用/订阅/交互后的释放阈值；测试可注入更短值。 */
  onDemandIdleMs?: number;
  logger?: Logger;
  telemetry?: McpTelemetryTracker;
}

export interface McpConnectionPool {
  acquireLease(options?: { leaseId?: string; sessionId?: string }): McpPort;
  close(): Promise<void>;
  /** 只读 MCP 驻留工作事实，供 CLI idle safety 使用；不发起 I/O。 */
  hasIdleBlockingWork(): boolean;
  stats(): { activeConnections: number; pendingCloseConnections: number };
}

interface PoolEntry {
  adapter: McpPort;
  closeTimer?: ReturnType<typeof setTimeout>;
  config: McpServerConfig;
  connectionContext: McpConnectionContext;
  key: string;
  refs: Set<string>;
  controller: AbortController;
  closing?: Promise<void>;
  serverName: string;
}

export function createMcpConnectionPool(options: McpConnectionPoolOptions): McpConnectionPool {
  const entries = new Map<string, PoolEntry>();
  const idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
  const logger = options.logger?.child({ module: "adapters.mcp.pool" });
  let closed = false;
  let leaseSequence = 0;
  // 各 lease 注册只读驻留事实；CLI idle safety 从这里读，不遍历或驱动连接状态。
  const leaseFacts = new Set<{ blocking(): boolean }>();
  const snapshotListeners = new Set<() => void>();
  const notifySnapshot = () => {
    for (const listener of snapshotListeners) {
      // 监听者属于不同会话：一个会话的错误不能中断其他会话的通知，也不能变成未捕获异常。
      try {
        listener();
      } catch (error) {
        logger?.error(
          "MCP snapshot listener failed",
          error instanceof Error ? error : new Error(String(error)),
          { event: "mcp.snapshot.listener_failed" },
        );
      }
    }
  };

  const closeEntry = (entry: PoolEntry): Promise<void> => {
    entry.closing ??= (async () => {
      if (entry.closeTimer) clearTimeout(entry.closeTimer);
      entry.closeTimer = undefined;
      if (entries.get(entry.key) === entry) entries.delete(entry.key);
      entry.controller.abort(new Error("MCP connection closed"));
      try {
        await entry.adapter.close();
        logger?.info("MCP pooled connection closed", {
          ...entry.connectionContext,
          event: "mcp.pool.connection.closed",
          mcpServerName: entry.serverName,
          status: "completed",
        });
      } finally {
        options.telemetry?.unregisterConnection({
          connectionId: entry.connectionContext.mcpConnectionId,
        });
      }
    })();
    return entry.closing;
  };
  const closeIdleEntry = (entry: PoolEntry): void => {
    void closeEntry(entry).catch((error: unknown) =>
      logger?.warn("MCP pooled connection close failed", {
        ...entry.connectionContext,
        event: "mcp.pool.connection.close.failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };

  const scheduleClose = (entry: PoolEntry): void => {
    if (entry.closeTimer) return;
    if (idleGraceMs <= 0) {
      closeIdleEntry(entry);
      return;
    }
    entry.closeTimer = setTimeout(() => {
      entry.closeTimer = undefined;
      if (entry.refs.size === 0) closeIdleEntry(entry);
    }, idleGraceMs);
    entry.closeTimer.unref?.();
  };

  const acquireLease = (leaseOptions: { leaseId?: string; sessionId?: string } = {}): McpPort => {
    if (closed) throw new Error("MCP connection pool is closed");
    const leaseId = `${++leaseSequence}:${leaseOptions.leaseId ?? "lease"}`;
    const sessionId = leaseOptions.sessionId?.trim() || undefined;
    const leased = new Map<string, string>();
    const configuredServers = new Map<string, McpServerConfig>();
    const appListeners = new Map<string, Set<{ listener: () => void; off: () => void }>>();
    const invalidateApps = (serverName: string) => {
      const watchers = appListeners.get(serverName);
      appListeners.delete(serverName);
      for (const watcher of watchers ?? []) {
        watcher.off();
        watcher.listener();
      }
    };
    // 经本租约登记的资源订阅：serverName → JSON [uri, subscriberKey]。
    // 释放时只退订这些键；修复前按会话前缀退订，同一会话的另一租约（重开时的重叠窗口）的订阅也被删掉。
    const subscriptions = createMcpLeaseSubscriptionRegistry();
    let leaseClosed = false;
    const leaseShutdown = new AbortController();
    let leaseClose: Promise<void> | undefined;
    const assertOpen = () => {
      if (leaseClosed || closed) throw new Error("MCP session lease is closed");
    };
    const callerSignal = (signal?: AbortSignal) =>
      signal ? AbortSignal.any([leaseShutdown.signal, signal]) : leaseShutdown.signal;
    const wait = async <T>(work: Promise<T>, signal = leaseShutdown.signal): Promise<T> => {
      signal.throwIfAborted();
      let abort: (() => void) | undefined;
      try {
        const value = await Promise.race([
          work,
          new Promise<never>((_, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
          }),
        ]);
        signal.throwIfAborted();
        return value;
      } finally {
        if (abort) signal.removeEventListener("abort", abort);
      }
    };
    const leaseListeners = new Set<() => void>();
    let sessionStartupReported = false;

    const requireEntry = (serverName: string): PoolEntry => {
      assertOpen();
      const key = leased.get(serverName);
      const entry = key ? entries.get(key) : undefined;
      if (!entry) throw new Error(`MCP server is not leased by this session: ${serverName}`);
      return entry;
    };

    const entryOf = (serverName: string): PoolEntry | undefined => {
      const key = leased.get(serverName);
      return key ? entries.get(key) : undefined;
    };

    const release = (
      serverName: string,
      dispose = false,
      immediate = false,
      closeWhenUnreferenced = false,
    ): Promise<void> | undefined => {
      const key = leased.get(serverName);
      if (!key) return;
      leased.delete(serverName);
      lazyActivity.clear(serverName);
      queueMicrotask(notifySnapshot);
      invalidateApps(serverName);
      const entry = entries.get(key);
      if (!entry) return;
      // 修复前租约释放后遍历不到旧 entry，登记与远端订阅一起泄漏。
      subscriptions.release(serverName, entry.adapter);
      if (!entry.refs.delete(leaseId)) return;
      options.telemetry?.releaseOwner({
        connectionId: entry.connectionContext.mcpConnectionId,
        ownerId: leaseId,
      });
      logger?.info("MCP connection lease released", {
        ...entry.connectionContext,
        event: "mcp.pool.lease.released",
        mcpLeaseId: leaseId,
        mcpServerName: serverName,
        refCount: entry.refs.size,
        ...(sessionId ? { sessionId } : {}),
      });
      if (entry.refs.size === 0) {
        // 配置移除（dispose）：旧配置不再被任何租约使用，立即关闭，失败只记日志。
        // 租约关闭（immediate）：session 隔离的连接立即释放并等待完成，其余按宽限期回收。
        // 按需空闲则不叠加 30 秒宽限；仍有其他 lease 时 refs 不为 0，不关闭共享连接。
        if (dispose) closeIdleEntry(entry);
        else if (immediate && entry.connectionContext.mcpIsolation === "session")
          return closeEntry(entry);
        else if (closeWhenUnreferenced) return closeEntry(entry);
        else scheduleClose(entry);
      }
    };

    // 连接任务按 entry key 计数：配置换代后，旧 observer 只能结束自己那一代的 pending，
    // 不能让新 entry 提前失去 idle 保护。
    const pendingConnectByEntry = new Map<string, number>();
    const beginPendingConnect = (entryKey: string): void => {
      pendingConnectByEntry.set(entryKey, (pendingConnectByEntry.get(entryKey) ?? 0) + 1);
    };
    const endPendingConnect = (entryKey: string): void => {
      const remaining = (pendingConnectByEntry.get(entryKey) ?? 0) - 1;
      if (remaining > 0) pendingConnectByEntry.set(entryKey, remaining);
      else pendingConnectByEntry.delete(entryKey);
    };
    const lazyActivity = createMcpOnDemandLeaseLifecycle({
      idleMs: options.onDemandIdleMs,
      isClosed: () => leaseClosed || closed,
      isOnDemand: (serverName) => onDemand.isOnDemand(serverName),
      getEntry: (serverName) => entryOf(serverName)?.adapter,
      getConnectionContext: (serverName) => entryOf(serverName)?.connectionContext,
      hasPendingConnect: (serverName) => {
        const currentKey = leased.get(serverName);
        return currentKey !== undefined && (pendingConnectByEntry.get(currentKey) ?? 0) > 0;
      },
      hasSubscriptions: (serverName) => subscriptions.hasActive(serverName),
      leaseId,
      logger,
      release: (serverName) => release(serverName, false, false, true),
      ...(sessionId ? { sessionId } : {}),
    });

    const acquire = async (
      serverName: string,
      config: McpServerConfig,
      connectOptions: McpConnectOptions = {},
    ): Promise<McpServerStatus> => {
      assertOpen();
      const signal = callerSignal(connectOptions.signal);
      signal.throwIfAborted();
      const key = connectionKey({
        config,
        connectOptions,
        leaseId,
        serverName,
      });
      const previousKey = leased.get(serverName);
      let entry = entries.get(key);
      let ownerAdded = false;
      if (entry) {
        if (entry.closeTimer) clearTimeout(entry.closeTimer);
        entry.closeTimer = undefined;
        const previousRefCount = entry.refs.size;
        entry.refs.add(leaseId);
        ownerAdded = entry.refs.size !== previousRefCount;
      } else {
        // 过去 pool、adapter 和 stdio PID 的日志彼此没有稳定关联键，无法从一个
        // session 追到实际 MCP 子进程。连接上下文在 entry 创建时固定，后续 lease 共用同一 ID。
        const connectionContext = createConnectionContext({
          config,
          connectOptions,
          sessionId,
        });
        options.telemetry?.registerConnection({
          connectionId: connectionContext.mcpConnectionId,
          isolation: connectionContext.mcpIsolation,
          serverName,
          ...(config.source
            ? {
                source:
                  config.source.kind === "user" || config.source.kind === "workspace"
                    ? "custom"
                    : config.source.kind,
              }
            : {}),
        });
        const adapter = options.createAdapter({
          connectionContext,
          config,
          serverName,
          workingDirectory: connectOptions.workingDirectory,
          ...(connectOptions.workspaceKey ? { workspaceKey: connectOptions.workspaceKey } : {}),
        });
        // 连接归 pool，不能继承第一个 session 的关闭信号，否则会连带中止其他 lease。
        const controller = new AbortController();
        adapter.onSnapshotChanged?.(notifySnapshot);
        entry = {
          adapter,
          config,
          controller,
          connectionContext,
          key,
          refs: new Set([leaseId]),
          serverName,
        };
        entries.set(key, entry);
        ownerAdded = true;
        logger?.info("MCP pooled connection created", {
          ...connectionContext,
          event: "mcp.pool.connection.created",
          mcpServerName: serverName,
          transport: config.type,
        });
      }
      if (previousKey && previousKey !== key) {
        invalidateApps(serverName);
        const previous = entries.get(previousKey);
        if (previous) {
          subscriptions.release(serverName, previous.adapter);
          if (previous.refs.delete(leaseId)) {
            options.telemetry?.releaseOwner({
              connectionId: previous.connectionContext.mcpConnectionId,
              ownerId: leaseId,
            });
            logger?.info("MCP connection lease released", {
              ...previous.connectionContext,
              event: "mcp.pool.lease.released",
              mcpLeaseId: leaseId,
              mcpServerName: serverName,
              refCount: previous.refs.size,
              ...(sessionId ? { sessionId } : {}),
            });
            if (previous.refs.size === 0) void closeEntry(previous);
          }
        }
      }
      leased.set(serverName, key);
      queueMicrotask(notifySnapshot);
      if (ownerAdded) {
        options.telemetry?.acquireOwner({
          connectionId: entry.connectionContext.mcpConnectionId,
          ownerId: leaseId,
          ...(sessionId ? { sessionId } : {}),
        });
      }
      if (previousKey !== key) {
        // workspace 隔离连接会被多个 session 共享，不能把首个 session 记成唯一 owner；
        // 单独记录 lease 生命周期才能准确表达多对一关系。
        logger?.info("MCP connection lease acquired", {
          ...entry.connectionContext,
          event: "mcp.pool.lease.acquired",
          mcpLeaseId: leaseId,
          mcpServerName: serverName,
          refCount: entry.refs.size,
          ...(sessionId ? { sessionId } : {}),
        });
      }
      // 租约先提交；每次等待直接交给连接 owner，不能复用首个 caller 的预算或取消结果。
      // 会话关闭或调用方取消只结束本次等待，连接任务仍归 adapter，不影响共享该连接的其他 lease。
      beginPendingConnect(key);
      let connecting: Promise<McpServerStatus>;
      try {
        connecting = entry.adapter.connectServer(serverName, config, {
          ...connectOptions,
          signal,
        });
      } catch (error) {
        endPendingConnect(key);
        throw error;
      }
      // 修复原因：caller 在握手中途取消时，过去 `wait` 立刻 reject 并跳过 touch；共享任务随后
      // 成功/失败都没有 activity 与 idle timer，连接会永久留在池里。按需连接的驻留事实必须由
      // 共享任务本身的最终结果驱动（成功和失败都挂计时），caller 等待只决定本次请求何时返回。
      // pending 计数也跟到任务 settle，避免 CLI 在共享握手仍进行时按空闲退出。
      const onDemandConfig = hasMcpOnDemandCatalog(config);
      const observedEntry = entry;
      const observedKey = key;
      // 旧 observer 只能作用原 entry/lease generation：配置换代后不能 touch 新连接。
      const isObservedEntryCurrent = (): boolean =>
        leased.get(serverName) === observedKey && entries.get(observedKey) === observedEntry;
      const settle = (): void => {
        try {
          if (onDemandConfig && isObservedEntryCurrent()) lazyActivity.touch(serverName);
        } finally {
          endPendingConnect(observedKey);
        }
      };
      // `connecting` 只是 caller 等待；共享任务收口必须由图中的 waitForServer(reconnect:false) 观察。
      const observing = onDemandConfig
        ? observeMcpSharedConnect({
            adapter: observedEntry.adapter,
            fallback: connecting,
            isCurrent: isObservedEntryCurrent,
            serverName,
            timeoutMs: CONNECT_TASK_OBSERVE_WINDOW_MS,
          })
        : connecting;
      const settled = observing.then(
        () => settle(),
        () => settle(),
      );
      // caller 可能先 abort，wait 还来不及订阅；观察分支仍要吞掉共享任务失败。
      void settled.catch(() => undefined);
      // 本次 caller 的等待只负责它自己的预算/取消，不改变共享任务生命周期。
      return await wait(connecting, signal);
    };

    const onDemand = createMcpOnDemandAdmission({
      isClosed: () => leaseClosed || closed,
      configured: (serverName) => configuredServers.get(serverName),
      entry: entryOf,
      callerSignal,
      acquire,
      connectionKey: (serverName, config, connectOptions) =>
        connectionKey({ serverName, config, connectOptions, leaseId }),
    });

    /**
     * CLI idle safety 的只读事实：只看本 lease 的 inflight、订阅、待交互和连接任务，
     * 不看 refs 本身。已连接但空闲的连接由 5 分钟定时器负责，不阻止进程按空闲退出。
     */
    const facts = {
      blocking(): boolean {
        if (leaseClosed || closed) return false;
        return pendingConnectByEntry.size > 0 || lazyActivity.hasBlockingWork(leased.keys());
      },
    };
    leaseFacts.add(facts);

    const snapshot = async (): Promise<McpConnectionSnapshot> => {
      assertOpen();
      const statuses: Record<string, McpServerStatus> = {};
      const tools: McpToolDescriptor[] = [];
      for (const [serverName, key] of leased) {
        const entry = entries.get(key);
        if (!entry) continue;
        const status = (await entry.adapter.status())[serverName];
        if (status) statuses[serverName] = status;
        tools.push(...(await entry.adapter.listTools()));
      }
      assertOpen();
      if (sessionId && !sessionStartupReported) {
        sessionStartupReported = true;
        const enabledServers = [...configuredServers].filter(
          ([, config]) => config.enabled !== false,
        );
        const connectedCount = enabledServers.filter(
          ([serverName]) => statuses[serverName]?.status === "connected",
        ).length;
        options.telemetry?.recordSessionStartup({
          configuredCount: enabledServers.length,
          connectedCount,
          failedCount: enabledServers.length - connectedCount,
          processCount: enabledServers.filter(
            ([serverName, config]) =>
              config.type === "stdio" && statuses[serverName]?.status === "connected",
          ).length,
          sessionId,
        });
      }
      return { statuses, tools };
    };

    // 修复原因：App 连接身份必须只有一种格式。waitForAppConnection 曾直接返回 adapter 原始快照，
    // appConnectionSnapshot 却带租约连接前缀；MCP App 打开时比较两者 identity，经 pool 的连接
    // 永远判为"连接不可用"（Windows E2E 插件沙箱握手失败，日志可见两种 identity）。
    const toLeaseSnapshot = (
      entry: PoolEntry,
      snapshot: { identity: string; generation: number } | null | undefined,
    ) =>
      snapshot
        ? {
            ...snapshot,
            identity: `${entry.connectionContext.mcpConnectionId}:${snapshot.identity}`,
          }
        : null;

    return {
      async waitForAppConnection(serverName) {
        const key = leased.get(serverName);
        if (!key) return null;
        const entry = entries.get(key);
        if (!entry) return null;
        // 连接任务归 adapter 的连接记录；同一 entry 内的重连由 adapter 按连接代际判定。
        try {
          const source = entry.adapter.waitForAppConnection
            ? await wait(entry.adapter.waitForAppConnection(serverName))
            : (entry.adapter.appConnectionSnapshot?.(serverName) ?? null);
          // 共享连接可能仍被其它会话持有；等待结束不能复活已释放或换源的本会话 lease。
          return !leaseClosed && leased.get(serverName) === key && entries.get(key) === entry
            ? toLeaseSnapshot(entry, source)
            : null;
        } catch (error) {
          if (leaseClosed) return null;
          throw error;
        }
      },
      onSnapshotChanged(listener) {
        snapshotListeners.add(listener);
        leaseListeners.add(listener);
        return () => {
          snapshotListeners.delete(listener);
          leaseListeners.delete(listener);
        };
      },
      appConnectionSnapshot(serverName) {
        const key = leased.get(serverName);
        const entry = key ? entries.get(key) : undefined;
        return entry
          ? toLeaseSnapshot(entry, entry.adapter.appConnectionSnapshot?.(serverName))
          : null;
      },
      onAppConnectionInvalidated(serverName, listener) {
        const entry = requireEntry(serverName);
        const watchers = appListeners.get(serverName) ?? new Set();
        const watcher = {
          listener,
          off: entry.adapter.onAppConnectionInvalidated?.(serverName, listener) ?? (() => {}),
        };
        watchers.add(watcher);
        appListeners.set(serverName, watchers);
        return () => {
          watcher.off();
          watchers.delete(watcher);
          if (!watchers.size) appListeners.delete(serverName);
        };
      },
      async callTool(
        request: McpCallToolRequest,
        callOptions?: McpCallToolOptions,
      ): Promise<McpToolCallResult> {
        await onDemand.ensure(request.serverName, callOptions?.signal);
        const entry = requireEntry(request.serverName);
        return await lazyActivity.withActivity(request.serverName, async () => {
          const signal = callerSignal(callOptions?.signal);
          if (!callOptions?.appConnection)
            return await entry.adapter.callTool(request, {
              ...callOptions,
              signal,
              // 其他 session 可以继续持有连接，但不能替已释放的本租约重放调用。
              retryAllowed: () =>
                leased.get(request.serverName) === entry.key &&
                entries.get(entry.key) === entry &&
                callOptions?.retryAllowed?.() !== false,
            });
          const current = entry.adapter.appConnectionSnapshot?.(request.serverName);
          // 同配置重新创建 adapter 时 generation 可从头计数，必须同时固定 pool entry 身份。
          if (
            !current ||
            `${entry.connectionContext.mcpConnectionId}:${current.identity}` !==
              callOptions.appConnection.identity ||
            current.generation !== callOptions.appConnection.generation
          )
            throw new Error("MCP App connection changed");
          return await entry.adapter.callTool(request, {
            ...callOptions,
            signal,
            appConnection: current,
          });
        });
      },
      async readResource(
        request: McpReadResourceRequest,
        callOptions?: McpCallToolOptions,
      ): Promise<McpReadResourceResult> {
        // 查看器打开/读取资源本身是真实使用：按需 server 在这里首次启动，不等模型工具调用。
        await onDemand.ensure(request.serverName, callOptions?.signal);
        const adapter = requireEntry(request.serverName).adapter;
        return await lazyActivity.withActivity(request.serverName, async () => {
          if (!adapter.readResource) {
            throw new Error(`MCP adapter does not support resources: ${request.serverName}`);
          }
          return await adapter.readResource(request, {
            ...callOptions,
            signal: callerSignal(callOptions?.signal),
          });
        });
      },
      // 资源列表与订阅经同一 entry 的 adapter；登记表在 adapter（连接层）里，多 session 共享。
      async listResources(request, callOptions) {
        await onDemand.ensure(request.serverName, callOptions?.signal);
        const adapter = requireEntry(request.serverName).adapter;
        return await lazyActivity.withActivity(request.serverName, async () => {
          if (!adapter.listResources) {
            throw new Error(`MCP adapter does not support resources: ${request.serverName}`);
          }
          return await adapter.listResources(request, {
            ...callOptions,
            signal: callerSignal(callOptions?.signal),
          });
        });
      },
      async listResourceTemplates(request, callOptions) {
        await onDemand.ensure(request.serverName, callOptions?.signal);
        const adapter = requireEntry(request.serverName).adapter;
        return await lazyActivity.withActivity(request.serverName, async () => {
          if (!adapter.listResourceTemplates) {
            throw new Error(`MCP adapter does not support resources: ${request.serverName}`);
          }
          return await adapter.listResourceTemplates(request, {
            ...callOptions,
            signal: callerSignal(callOptions?.signal),
          });
        });
      },
      async subscribeResource(request, callOptions) {
        // 订阅是驻留工作：启动后一直持有保护，直到明确退订或租约释放。
        await onDemand.ensure(request.serverName, callOptions?.signal);
        const adapter = requireEntry(request.serverName).adapter;
        if (!adapter.subscribeResource) {
          throw new Error(`MCP adapter does not support resources: ${request.serverName}`);
        }
        const registration = subscriptions.begin(request, adapter);
        try {
          await lazyActivity.withActivity(request.serverName, async () =>
            adapter.subscribeResource!(request, {
              ...callOptions,
              signal: callerSignal(callOptions?.signal),
            }),
          );
          registration.complete();
        } finally {
          registration.settle();
        }
      },
      async unsubscribeResource(request, callOptions) {
        // 空闲已释放的连接没有订阅可退，不能为了退订重新启动 server。
        const current = entryOf(request.serverName);
        if (!current) {
          subscriptions.remove(request.serverName, request.uri, request.subscriberKey);
          return;
        }
        subscriptions.remove(request.serverName, request.uri, request.subscriberKey);
        if (!current.adapter.unsubscribeResource) return;
        await lazyActivity.withActivity(request.serverName, async () =>
          current.adapter.unsubscribeResource!(request, {
            ...callOptions,
            signal: callerSignal(callOptions?.signal),
          }),
        );
      },
      async unsubscribeResourcesBySubscriber(prefix) {
        subscriptions.removeBySubscriber(prefix);
        let released = 0;
        const seen = new Set<string>();
        for (const key of leased.values()) {
          if (seen.has(key)) continue;
          seen.add(key);
          const adapter = entries.get(key)?.adapter;
          if (adapter?.unsubscribeResourcesBySubscriber) {
            released += await adapter.unsubscribeResourcesBySubscriber(prefix);
          }
        }
        return released;
      },
      close(): Promise<void> {
        leaseClosed = true;
        leaseShutdown.abort(new Error("MCP session lease closed"));
        lazyActivity.clearAll();
        for (const listener of leaseListeners) snapshotListeners.delete(listener);
        leaseListeners.clear();
        leaseClose ??= Promise.allSettled(
          [...leased.keys()].map((name) => release(name, false, true)),
        )
          .then((results) => {
            const errors = results.flatMap((result) =>
              result.status === "rejected" ? [result.reason] : [],
            );
            if (errors.length) throw new AggregateError(errors, "MCP lease cleanup failed");
          })
          // 清理完成后才撤下 idle 事实，避免 CLI 在连接关闭途中退出。
          .finally(() => leaseFacts.delete(facts));
        return leaseClose;
      },
      async connectConfiguredServers(
        servers: Record<string, McpServerConfig>,
        connectOptions: McpConnectOptions = {},
      ): Promise<McpConnectionSnapshot> {
        assertOpen();
        callerSignal(connectOptions.signal).throwIfAborted();
        configuredServers.clear();
        for (const [serverName, config] of Object.entries(servers)) {
          configuredServers.set(serverName, config);
        }
        const deferredNames = onDemand.configure(connectOptions);
        for (const [serverName, key] of leased) {
          const config = servers[serverName];
          if (
            !config ||
            (deferredNames.has(serverName) && onDemand.shouldReplace(serverName, config, key))
          )
            release(serverName, true);
        }
        await Promise.all(
          Object.entries(servers)
            .filter(([serverName]) => !deferredNames.has(serverName))
            .map(([serverName, config]) => acquire(serverName, config, connectOptions)),
        );
        callerSignal(connectOptions.signal).throwIfAborted();
        return await wait(snapshot(), callerSignal(connectOptions.signal));
      },
      async connectServer(
        serverName: string,
        config: McpServerConfig,
        connectOptions: McpConnectOptions = {},
      ): Promise<McpServerStatus> {
        return await acquire(serverName, config, connectOptions);
      },
      async disconnectServer(serverName: string): Promise<McpServerStatus | undefined> {
        const key = leased.get(serverName);
        const entry = key ? entries.get(key) : undefined;
        const status = entry ? (await entry.adapter.status())[serverName] : undefined;
        release(serverName);
        return status
          ? {
              ...status,
              status: "disconnected",
              toolCount: 0,
              updatedAt: new Date().toISOString(),
            }
          : undefined;
      },
      async listTools(): Promise<McpToolDescriptor[]> {
        return (await snapshot()).tools;
      },
      getToolSnapshot(): Record<string, McpServerToolSnapshot> {
        const result: Record<string, McpServerToolSnapshot> = {};
        for (const [serverName, key] of leased) {
          const entry = entries.get(key);
          if (!entry) continue;
          const adapterSnapshot = entry.adapter.getToolSnapshot();
          const current = adapterSnapshot[serverName];
          if (current) {
            // 版本号带连接 ID：同名 server 换成新的池化连接后，版本不会与旧连接撞号。
            result[serverName] = current.toolsVersion
              ? {
                  ...current,
                  toolsVersion: `${entry.connectionContext.mcpConnectionId}:${current.toolsVersion}`,
                }
              : current;
          }
        }
        return result;
      },
      async waitForServer(
        serverName: string,
        waitOptions: McpWaitForServerOptions,
      ): Promise<{ timedOut: boolean }> {
        waitOptions.signal?.throwIfAborted();
        const existing = entryOf(serverName);
        if (!existing) {
          const activation = onDemand.activateForWait(serverName, waitOptions);
          if (!activation) return { timedOut: false };
          const result = await activation;
          if (result.timedOut) return result;
          return (
            (await entryOf(serverName)?.adapter.waitForServer?.(serverName, waitOptions)) ?? {
              timedOut: false,
            }
          );
        }
        return (
          (await existing.adapter.waitForServer?.(serverName, waitOptions)) ?? { timedOut: false }
        );
      },
      async pingServer(serverName: string, pingOptions?: { timeoutMs?: number }): Promise<boolean> {
        const key = leased.get(serverName);
        const entry = key ? entries.get(key) : undefined;
        if (!entry) return false;
        return (await entry.adapter.pingServer?.(serverName, pingOptions)) ?? true;
      },
      hasIdleBlockingWork(): boolean {
        return facts.blocking();
      },
      async status(): Promise<Record<string, McpServerStatus>> {
        return (await snapshot()).statuses;
      },
    };
  };

  return {
    acquireLease,
    async close(): Promise<void> {
      closed = true;
      const pending = [...entries.values()];
      entries.clear();
      await Promise.all(pending.map(closeEntry));
    },
    hasIdleBlockingWork(): boolean {
      if (closed) return false;
      for (const facts of leaseFacts) if (facts.blocking()) return true;
      return false;
    },
    stats() {
      return {
        activeConnections: entries.size,
        pendingCloseConnections: [...entries.values()].filter((entry) => entry.refs.size === 0)
          .length,
      };
    },
  };
}

function createConnectionContext(input: {
  config: McpServerConfig;
  connectOptions: McpConnectOptions;
  sessionId?: string;
}): McpConnectionContext {
  const mcpIsolation = input.config.isolation === "workspace" ? "workspace" : "session";
  const workspaceKey = resolveWorkspaceKey(input.connectOptions);
  return {
    mcpConnectionId: randomUUID(),
    mcpIsolation,
    ...(workspaceKey ? { workspaceKey } : {}),
    ...(mcpIsolation === "session" && input.sessionId ? { sessionId: input.sessionId } : {}),
  };
}

function resolveWorkspaceKey(connectOptions: McpConnectOptions): string | undefined {
  return (
    connectOptions.workspaceIdentity?.trim() || connectOptions.workingDirectory?.trim() || undefined
  );
}

function connectionKey(input: {
  config: McpServerConfig;
  connectOptions: McpConnectOptions;
  leaseId: string;
  serverName: string;
}): string {
  // 默认 session isolation；只有明确声明 workspace 的无状态 server 才允许跨 session 复用。
  // 共享按工作目录分组（stdio 进程的 cwd）；会话 key 也进入分组，因为 adapter 在创建时固定 key，
  // 同一 cwd 下 key 不同的会话（例如受管 worktree 目录又被单独添加为项目）若复用连接，官方 MCP
  // 授权头会按第一个会话的 key 路由（MR !3520 review SG-01）。
  const scope =
    input.config.isolation === "workspace"
      ? [
          resolveWorkspaceKey(input.connectOptions) ?? "",
          input.connectOptions.workspaceKey ?? "",
        ].join("\u0000")
      : input.leaseId;
  return [input.serverName, scope, mcpConfigKey(input.config)].join("\u0000");
}

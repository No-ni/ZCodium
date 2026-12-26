import {
  resolveWorkspaceKey,
  zcodeProtocolErrorCodes,
  zcodeProtocolMethods,
  zcodeRuntimeAdmissionSealedReason,
  sessionLifecycleParamsSchema,
  sessionLifecycleActivationParamsSchema,
  zcodeRuntimeCapabilitiesSchema,
  type ZCodeWorkspaceRef,
  sessionLifecycleSnapshotSchema,
  sessionLifecycleResultSchema,
} from "@zcode/shared";
import { ZCodeStorageStartupGate } from "#src/zcode-agent/zcodeStorageStartupGate.js";
import { Emitter } from "@zcode/rpc";
import { zcodePluginStartupDegradedSchema, zcodeProtocolNotifications } from "@zcode/shared";
import type { IDisposable } from "@zcode/rpc";
import type {
  ZCodeProtocolMethod,
  ZCodeProtocolNotification,
  ZCodeProtocolRequest,
  ZCodeProtocolRequestId,
  ZCodeProtocolTrace,
} from "@zcode/shared";
import {
  V4_METHODS,
  commandsQueryParamsSchema,
  parseConversationTopic,
  parseSessionsIndexTopic,
  parseWorkspaceConfigTopic,
  type V4Method,
} from "@zcode/shared/zcode-protocol-v4";
import type { z } from "zod";
import type { ZCodeProtocolTransport } from "./zcodeProtocolTransport.js";

/** 客户端可发的方法名：旧 zcodeProtocolMethods + v4/*（M3 起并存，M5 波次 2 收敛为 v4）。 */
export type ZCodeProtocolClientMethod = ZCodeProtocolMethod | V4Method;

interface ZCodeProtocolClientOptions {
  requireStorageStartup?: boolean;
  requestTimeoutMs?: number;
}

export interface ZCodeProtocolRequestTimeoutEvent {
  method: ZCodeProtocolClientMethod;
  requestId: ZCodeProtocolRequestId;
  timeoutMs: number;
}

interface PendingRequest<T> {
  method: string;
  observation: boolean;
  timeout: ReturnType<typeof setTimeout>;
  resumeTimeout: () => void;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  /** dispose 批量拒绝时在此处挂 no-op catch，防止"取消即 unhandled"（见 rejectAll）。 */
  promise?: Promise<T>;
  resultSchema?: z.ZodType<T>;
  cleanupAbort?: () => void;
}

interface ZCodeProtocolClientRequestOptions {
  /** 单 session 操作超时不能擅自回收整个 workspace；后端仍持有操作，可另行查询。 */
  invalidateConnectionOnTimeout?: boolean;
  /** 观测不得参与 runtime 健康判定或业务空闲续期；默认保持业务请求语义。 */
  lifecycle?: "operation" | "observation";
  /**
   * 只读状态探测可显式禁止封板后的自动重取，避免展示请求隐式拉起新 CLI。
   * 只对已证明“dispatch 前被拒”的封板错误生效，不影响其它请求。
   */
  allowRetirementRecovery?: boolean;
  signal?: AbortSignal;
  trace?: ZCodeProtocolTrace;
  timeoutMs?: number;
}

export const DEFAULT_ZCODE_PROTOCOL_REQUEST_TIMEOUT_MS = 3 * 60_000;

class ZCodeProtocolClientError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "ZCodeProtocolClientError";
  }
}

function isRuntimePreparingShutdownError(error: unknown): boolean {
  if (
    error === null ||
    typeof error !== "object" ||
    (error as { code?: unknown }).code !== zcodeProtocolErrorCodes.runtimePreparingShutdown
  ) {
    return false;
  }
  const data = (error as { data?: unknown }).data;
  return (
    data !== null &&
    typeof data === "object" &&
    (data as { reason?: unknown }).reason === zcodeRuntimeAdmissionSealedReason
  );
}

/** 协议参数里可证明 workspace 归属的显式事实；不包含任何猜测或物理 key 推断。 */
export interface ZCodeRetirementWorkspaceFacts {
  /** 已由协议给出、可直接按已登记 key 回查的隔离键。 */
  workspaceIds: string[];
  /** 已由协议给出的 sessionId；调用方须用 client 已登记归属表解析。 */
  sessionIds: string[];
}

function isProtocolRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 按现有协议 schema 和公开 topic 解析规则提取封板重试的 workspace 证据。
 *
 * 只认协议显式字段：
 * - workspace ref（workspaceKey，或 workspacePath + workspaceIdentity 的隔离键）
 * - 顶层 workspaceId（如 sessionsIndex/reconcile）
 * - sessionId/sessionID/envelope.sessionId
 * - conversation/<sessionId>、sessions-index/<workspaceId>、workspace-config/<workspaceId>
 * - commands/query 的 commands[].sessionId（null 是全局桶，不参与归属）
 *
 * 解析结果必须再与 client 已登记的 workspace/session 归属交叉校验；这里不按
 * 字符串内容猜测、不推断进程池 key，也不做“唯一 workspace”回退。
 */
export function extractRetirementWorkspaceFacts(
  method: string,
  params: unknown,
): ZCodeRetirementWorkspaceFacts {
  const data = isProtocolRecord(params) ? params : {};
  const workspaceIds = new Set<string>();
  const sessionIds = new Set<string>();

  const collectWorkspaceRef = (value: unknown): void => {
    if (!isProtocolRecord(value)) return;
    // ref 自带的 workspaceKey 是唯一身份；worktree 会话的 cwd 不能当 owner。
    if (typeof value.workspaceKey === "string" && value.workspaceKey.trim().length > 0) {
      workspaceIds.add(value.workspaceKey.trim());
      return;
    }
    if (typeof value.workspacePath === "string" && value.workspacePath.length > 0) {
      workspaceIds.add(
        resolveWorkspaceKey({
          workspacePath: value.workspacePath,
          ...(typeof value.workspaceIdentity === "string"
            ? { workspaceIdentity: value.workspaceIdentity }
            : {}),
        }),
      );
    }
  };
  if (isProtocolRecord(data.workspace)) collectWorkspaceRef(data.workspace);
  else collectWorkspaceRef(data);

  if (typeof data.workspaceId === "string" && data.workspaceId.trim().length > 0) {
    workspaceIds.add(data.workspaceId.trim());
  }

  const collectSession = (value: unknown): void => {
    if (typeof value === "string" && value.length > 0) sessionIds.add(value);
  };
  collectSession(data.sessionId);
  collectSession(data.sessionID);
  if (isProtocolRecord(data.envelope)) collectSession(data.envelope.sessionId);

  if (typeof data.topic === "string") {
    const topicWorkspaceId =
      parseSessionsIndexTopic(data.topic) ?? parseWorkspaceConfigTopic(data.topic);
    if (topicWorkspaceId) workspaceIds.add(topicWorkspaceId);
    collectSession(parseConversationTopic(data.topic));
  }

  if (method === V4_METHODS.commandsQuery) {
    // strict schema 先证明形状；commands[].sessionId 是唯一归属事实来源。
    const query = commandsQueryParamsSchema.safeParse(params);
    if (query.success) {
      for (const key of query.data.commands) {
        if (key.sessionId !== null) collectSession(key.sessionId);
      }
    }
  }

  return { workspaceIds: [...workspaceIds], sessionIds: [...sessionIds] };
}

/** 已登记归属的解析结果；sessionIds 用于在新 client 上重建同一批 session 归属。 */
export interface ZCodeRetirementWorkspaceSelection<T> {
  target: T;
  sessionIds: string[];
}

/**
 * 用 client 已登记的 workspace/session 归属解析重试目标。
 *
 * - 每个显式 workspaceId 都必须命中已登记 workspace；任何缺失都返回 undefined。
 * - 每个显式 sessionId 都必须命中已登记 session→workspace；任何缺失都返回 undefined。
 * - 多个 workspace 或多个 session 指向不同 workspace（含 workspace 与 session 冲突）
 *   返回 undefined，宁可让原始封板错误上抛，也不跨工作区重试。
 * - 只有完全没有显式事实时才兼容旧 CLI 的唯一 workspace；显式事实解析失败绝不回退。
 */
export function resolveRetirementWorkspaceSelection<T>(input: {
  facts: ZCodeRetirementWorkspaceFacts;
  workspaces: ReadonlyMap<string, T>;
  sessions: ReadonlyMap<string, string> | undefined;
}): ZCodeRetirementWorkspaceSelection<T> | undefined {
  const { facts, workspaces, sessions } = input;
  const workspaceKeys = new Set<string>();
  for (const workspaceId of facts.workspaceIds) {
    if (!workspaces.has(workspaceId)) return undefined;
    workspaceKeys.add(workspaceId);
  }
  const sessionKeys = new Set<string>();
  for (const sessionId of facts.sessionIds) {
    const workspaceKey = sessions?.get(sessionId);
    if (!workspaceKey) return undefined;
    sessionKeys.add(workspaceKey);
  }
  if (workspaceKeys.size > 1 || sessionKeys.size > 1) return undefined;
  const workspaceKey = workspaceKeys.values().next().value;
  const sessionKey = sessionKeys.values().next().value;
  if (workspaceKey !== undefined && sessionKey !== undefined && workspaceKey !== sessionKey) {
    return undefined;
  }
  const key = workspaceKey ?? sessionKey;
  if (key === undefined) {
    // 旧 CLI 单工作区兼容：没有显式事实时才允许唯一已登记工作区；显式事实缺失已在上面拒绝。
    if (facts.workspaceIds.length > 0 || facts.sessionIds.length > 0) return undefined;
    if (workspaces.size !== 1) return undefined;
    const target = workspaces.values().next().value;
    return target === undefined ? undefined : { target, sessionIds: [] };
  }
  const target = workspaces.get(key);
  return target === undefined ? undefined : { target, sessionIds: [...facts.sessionIds] };
}

export class ZCodeProtocolRequestTimeoutError extends Error {
  constructor(
    readonly method: ZCodeProtocolClientMethod,
    readonly requestId: ZCodeProtocolRequestId,
    readonly timeoutMs: number,
  ) {
    super(`ZCode Protocol request timed out: ${method}`);
    this.name = "ZCodeProtocolRequestTimeoutError";
  }
}

export class ZCodeProtocolClient implements IDisposable {
  /** 与已连接 workspace 的 CLI 生命周期 owner 通信；此入口不拉起或重启整个进程。 */
  readonly sessionLifecycle = {
    getState: (sessionId: string) =>
      this.request(
        zcodeProtocolMethods.sessionLifecycleGetState,
        sessionLifecycleParamsSchema.parse({ sessionId }),
        sessionLifecycleSnapshotSchema,
        { lifecycle: "observation" },
      ),
    ensureReady: (sessionId: string, workspace?: ZCodeWorkspaceRef) =>
      this.requestSessionActivation(
        zcodeProtocolMethods.sessionLifecycleEnsureReady,
        sessionId,
        workspace,
      ),
    stop: async (sessionId: string): Promise<void> => {
      await this.request(
        zcodeProtocolMethods.sessionLifecycleStop,
        sessionLifecycleParamsSchema.parse({ sessionId }),
        sessionLifecycleResultSchema,
        { invalidateConnectionOnTimeout: false },
      );
    },
    restart: (sessionId: string, workspace?: ZCodeWorkspaceRef) =>
      this.requestSessionActivation(
        zcodeProtocolMethods.sessionLifecycleRestart,
        sessionId,
        workspace,
      ),
  };

  private async requestSessionActivation(
    method:
      | typeof zcodeProtocolMethods.sessionLifecycleEnsureReady
      | typeof zcodeProtocolMethods.sessionLifecycleRestart,
    sessionId: string,
    workspace?: ZCodeWorkspaceRef,
  ) {
    if (workspace) {
      // 旧 CLI 的严格参数不接受 workspace；不能退回会丢失归属的重启，也不能重启整个进程。
      const capabilities = await this.request(
        zcodeProtocolMethods.runtimeCapabilities,
        {},
        zcodeRuntimeCapabilitiesSchema,
        // 能力查询是观察请求，等待超时不能淘汰共享 CLI 连接。
        { lifecycle: "observation" },
      );
      if (!capabilities.sessionLifecycleWorkspace)
        throw new Error("fault.sessionLifecycle.unsupported");
    }
    return this.request(
      method,
      sessionLifecycleActivationParamsSchema.parse({ sessionId, workspace }),
      sessionLifecycleResultSchema,
      { invalidateConnectionOnTimeout: false },
    );
  }

  readonly storageStartup: ZCodeStorageStartupGate;
  private readonly pending = new Map<string, PendingRequest<unknown>>();
  private readonly notificationEmitter = new Emitter<ZCodeProtocolNotification>();
  private readonly requestEmitter = new Emitter<ZCodeProtocolRequest>();
  private readonly requestTimeoutEmitter = new Emitter<ZCodeProtocolRequestTimeoutEvent>();
  // 业务请求归零时触发；观测完成不能给被观察进程续命。
  private readonly pendingDrainedEmitter = new Emitter<void>();
  private readonly closeEmitter = new Emitter<void>();
  private readonly disposables: IDisposable[] = [];
  private nextRequestId = 1;
  private disposed = false;
  private admissionSealed = false;
  private readonly requestTimeoutMs: number;
  private retirementRecovery?: (
    method: ZCodeProtocolClientMethod,
    params: unknown,
  ) => Promise<ZCodeProtocolClient | undefined>;

  /**
   * client 是否已 dispose（进程被回收/transport 关闭后为 true）。
   * 调用方（如 getClient 复用 active entry）必须在复用前检查此标记，
   * 避免对一个已被 processManager 回收但尚未触发 onClose 的 client 发请求，
   * 否则会立即抛 "ZCode Protocol client is disposed"。
   */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** CLI 已对本连接封板；该 client 不得再被服务缓存复用。 */
  get isAdmissionSealed(): boolean {
    return this.admissionSealed;
  }

  readonly onNotification = this.notificationEmitter.event;
  /** 当前连接的降级投影；新进程的新连接自然重置，不跨进程保存。 */
  pluginStartupDegraded = false;
  /**
   * ProcessManager 在 spawn 后注入。CLI 封板后的旧 client 命令会收到
   * runtimePreparingShutdown + data.reason；该响应保证命令未 dispatch，由 Service
   * 的正式 workspace 入口重取 client 后安全重试一次。
   */
  setRetirementRecovery(
    recovery: (
      method: ZCodeProtocolClientMethod,
      params: unknown,
    ) => Promise<ZCodeProtocolClient | undefined>,
  ): void {
    this.retirementRecovery = recovery;
  }
  readonly onRequest = this.requestEmitter.event;
  readonly onRequestTimeout = this.requestTimeoutEmitter.event;
  readonly onPendingRequestsDrained = this.pendingDrainedEmitter.event;
  readonly onClose = this.closeEmitter.event;

  /** 当前尚未收到响应的请求数。 */
  get pendingRequestCount(): number {
    return this.pending.size;
  }

  get pendingOperationRequestCount(): number {
    let count = 0;
    for (const pending of this.pending.values()) if (!pending.observation) count += 1;
    return count;
  }

  constructor(
    private readonly transport: ZCodeProtocolTransport,
    options?: ZCodeProtocolClientOptions,
  ) {
    this.storageStartup = new ZCodeStorageStartupGate(options?.requireStorageStartup ?? false);
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_ZCODE_PROTOCOL_REQUEST_TIMEOUT_MS;
    this.disposables.push(
      transport.onMessage((message) => this.handleMessage(message)),
      transport.onClose((event) => {
        this.storageStartup.dispose();
        const suffix = event.reason ? `: ${event.reason}` : "";
        this.rejectAll(new Error(`ZCode agent transport closed${suffix}`));
        this.closeEmitter.fire();
      }),
    );
  }

  get transportKind() {
    return this.transport.kind;
  }

  /**
   * 非 async 包装（CR 意见）：调用方持有的是本方法返回的 Promise，而 async 实现内部的
   * resultPromise 经 return 传播拒绝时，外层 Promise 独立参与 unhandledRejection 判定。
   * no-op catch 必须挂在最终返回对象创建点，才能覆盖 dispose/transport close 的批量拒绝
   * 与调用方挂靠 .catch() 之间的时序窗口。该 handler 只影响 unhandled 判定，不改变
   * rejection 向真实 awaiter 的传播；代价是调用方 fire-and-forget 忘挂 catch 时不再有
   * unhandled 噪声暴露，属可接受取舍（仓库内 void 调用点均自带 catch）。
   */
  request<T = unknown>(
    method: ZCodeProtocolClientMethod,
    params?: unknown,
    resultSchema?: z.ZodType<T>,
    options?: ZCodeProtocolClientRequestOptions,
  ): Promise<T> {
    const requestPromise = this.requestWithRetirementRecovery(
      method,
      params,
      resultSchema,
      options,
      true,
    );
    void requestPromise.catch(() => undefined);
    return requestPromise;
  }

  /**
   * 只对 runtimePreparingShutdown 重试：CLI 在 dispatch 前拒绝，命令未 accepted，
   * 不会产生重复副作用。已经进入 dispatch 的超时/断连不走这里，避免重放已接受命令。
   */
  private async requestWithRetirementRecovery<T>(
    method: ZCodeProtocolClientMethod,
    params: unknown,
    resultSchema: z.ZodType<T> | undefined,
    options: ZCodeProtocolClientRequestOptions | undefined,
    allowRetirementRetry: boolean,
  ): Promise<T> {
    try {
      return await this.requestImpl(method, params, resultSchema, options);
    } catch (error) {
      if (!isRuntimePreparingShutdownError(error)) throw error;
      // 即使 prepare 响应晚于 Host observation timeout，明确封板错误也证明 CLI 已关闭 admission。
      this.admissionSealed = true;
      if (!allowRetirementRetry || method === zcodeProtocolMethods.runtimePrepareShutdown) {
        throw error;
      }
      // 只有稳定 code + strict data.reason 才证明命令在 dispatch 前被拒；既有业务
      // busy/read-only 错误（即使复用同一数值码）不得走重试。
      if (
        options?.lifecycle === "observation" ||
        options?.allowRetirementRecovery === false ||
        !this.retirementRecovery
      ) throw error;
      options?.signal?.throwIfAborted();
      const replacement = await this.retirementRecovery(method, params);
      options?.signal?.throwIfAborted();
      if (!replacement || replacement === this || replacement.isDisposed) throw error;
      return replacement.requestWithRetirementRecovery(
        method,
        params,
        resultSchema,
        options,
        false,
      );
    }
  }

  private async requestImpl<T = unknown>(
    method: ZCodeProtocolClientMethod,
    params?: unknown,
    resultSchema?: z.ZodType<T>,
    options?: ZCodeProtocolClientRequestOptions,
  ): Promise<T> {
    this.assertNotDisposed();
    // 不先创建请求/启动 watchdog；只在真实 COMMIT 后进入原有协议请求生命周期。
    if (this.storageStartup.isWaiting) await this.storageStartup.wait(options?.signal);
    this.assertNotDisposed();
    options?.signal?.throwIfAborted();
    const id = this.nextRequestId++;
    const requestKey = String(id);
    const requestTimeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;
    const observation = options?.lifecycle === "observation";

    const resultPromise = new Promise<T>((resolve, reject) => {
      const expire = () => {
        const pending = this.pending.get(requestKey);
        pending?.cleanupAbort?.();
        this.deletePending(requestKey);
        const error = new ZCodeProtocolRequestTimeoutError(method, id, requestTimeoutMs);
        // 子进程仍存活但协议 event loop 已无响应时，只让单次 request 超时是不够的：
        // process manager 仍复用这个 stale client，导致后续 plugins/list 等请求连续卡在超时窗口。
        // 超时事件把“连接已不可信”的事实上抛给 owner，由 owner 负责淘汰进程。
        // 资源查询的短超时只表示本轮无数据，不能被升级成整个 Agent 的故障回收。
        if (!observation && options?.invalidateConnectionOnTimeout !== false) {
          this.requestTimeoutEmitter.fire({ method, requestId: id, timeoutMs: requestTimeoutMs });
        }
        reject(error);
      };
      const timeout = setTimeout(expire, requestTimeoutMs);

      const abortHandler = () => {
        const pending = this.pending.get(requestKey);
        if (!pending) return;
        clearTimeout(pending.timeout);
        pending.cleanupAbort?.();
        this.deletePending(requestKey);
        const reason = options?.signal?.reason;
        reject(
          reason instanceof Error ? reason : new DOMException("Request aborted", "AbortError"),
        );
      };
      const pending: PendingRequest<T> = {
        method,
        observation,
        timeout,
        resumeTimeout: () => {
          pending.timeout = setTimeout(expire, requestTimeoutMs);
        },
        resolve: resolve as (value: unknown) => void,
        reject,
        // Bug 复盘：这里曾在 executor 内直接引用外层 resultPromise，触发 TDZ
        // ReferenceError（executor 同步运行于 const 赋值完成之前），每次 request 即抛。
        // promise 绑定延后到 new Promise 返回之后完成。
        resultSchema,
        cleanupAbort: () => options?.signal?.removeEventListener("abort", abortHandler),
      };
      this.pending.set(requestKey, pending as PendingRequest<unknown>);
      if (options?.signal?.aborted) {
        abortHandler();
      } else {
        options?.signal?.addEventListener("abort", abortHandler, { once: true });
      }
    });

    // executor 内 pending.set 已同步完成；此处 resultPromise 已就绪，补绑给
    // rejectAll 做 dispose 批量拒绝的 no-op catch。同步 abort 场景 pending 已
    // 删除，get 返回 undefined，安全跳过。
    const registeredPending = this.pending.get(requestKey);
    if (registeredPending) {
      registeredPending.promise = resultPromise;
    }

    // 已在发送前取消的请求不能继续写入 transport；否则服务端会执行一个客户端已经
    // 放弃、也无法接收响应的模型任务。
    if (!this.pending.has(requestKey)) {
      return resultPromise;
    }

    try {
      await this.transport.send({
        id,
        method,
        params,
        ...(options?.trace ? { trace: options.trace } : {}),
      });
    } catch (error) {
      const pending = this.pending.get(requestKey);
      if (pending) {
        clearTimeout(pending.timeout);
        pending.cleanupAbort?.();
        this.deletePending(requestKey);
      }
      throw error;
    }

    return resultPromise;
  }

  async notify(method: ZCodeProtocolClientMethod, params?: unknown): Promise<void> {
    this.assertNotDisposed();
    await this.transport.send({ method, params });
  }

  async respond(id: ZCodeProtocolRequestId, result: unknown): Promise<void> {
    this.assertNotDisposed();
    await this.transport.send({ id, result });
  }

  async respondError(
    id: ZCodeProtocolRequestId,
    error: { code: number; message: string; data?: unknown },
  ): Promise<void> {
    this.assertNotDisposed();
    await this.transport.send({ id, error });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.disposeLocalResources();
    this.transport.dispose();
  }

  async disposeAndWait(options?: { deadlineAtMs?: number }): Promise<void> {
    const wasDisposed = this.disposed;
    if (!wasDisposed) {
      this.disposed = true;
      this.disposeLocalResources();
    }
    if (this.transport.disposeAndWait) {
      await this.transport.disposeAndWait(options);
      return;
    }
    if (!wasDisposed) {
      this.transport.dispose();
    }
  }

  private handleMessage(message: unknown): void {
    if (!message || typeof message !== "object") {
      return;
    }

    if ("result" in message && "id" in message) {
      this.resolveResponse(
        (message as { id: ZCodeProtocolRequestId; result: unknown }).id,
        (message as { result: unknown }).result,
      );
      return;
    }

    if ("error" in message && "id" in message) {
      const errorMessage = message as {
        id: ZCodeProtocolRequestId;
        error: { code: number; message: string; data?: unknown };
      };
      this.rejectResponse(
        errorMessage.id,
        new ZCodeProtocolClientError(
          errorMessage.error.message,
          errorMessage.error.code,
          errorMessage.error.data,
        ),
      );
      return;
    }

    if ("method" in message && "id" in message) {
      this.requestEmitter.fire(message as ZCodeProtocolRequest);
      return;
    }

    if ("method" in message) {
      if (
        message.method === zcodeProtocolNotifications.pluginStartupDegraded &&
        zcodePluginStartupDegradedSchema.safeParse((message as ZCodeProtocolNotification).params)
          .success
      ) {
        this.pluginStartupDegraded = true;
      }
      if (
        message.method === "startup/storageState" &&
        this.storageStartup.accept((message as ZCodeProtocolNotification).params)
      ) {
        // 自定义/旧部署命令无法事先声明能力；首个请求可能已发出。只有首次合法启动帧
        // 能暂停这些计时器，ready 后恢复；该进程的终态不能被后续通知重新续期。
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timeout);
          if (this.storageStartup.snapshot?.phase === "ready") pending.resumeTimeout();
        }
        if (this.storageStartup.snapshot?.phase === "failed") {
          this.rejectAll(
            new Error(`SQLite startup failed: ${this.storageStartup.snapshot.errorCode}`),
          );
        }
      }
      this.notificationEmitter.fire(message as ZCodeProtocolNotification);
    }
  }

  private resolveResponse(id: ZCodeProtocolRequestId, result: unknown): void {
    const requestKey = String(id);
    const pending = this.pending.get(requestKey);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    pending.cleanupAbort?.();
    this.deletePending(requestKey);

    try {
      const parsed = pending.resultSchema ? pending.resultSchema.parse(result) : result;
      pending.resolve(parsed);
    } catch (error) {
      pending.reject(
        error instanceof Error
          ? error
          : new Error(`ZCode Protocol response parse failed: ${pending.method}`),
      );
    }
  }

  private rejectResponse(id: ZCodeProtocolRequestId, error: Error): void {
    const requestKey = String(id);
    const pending = this.pending.get(requestKey);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    pending.cleanupAbort?.();
    this.deletePending(requestKey);
    pending.reject(error);
  }

  private rejectAll(error: Error): void {
    const hadPending = this.pendingOperationRequestCount > 0;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.cleanupAbort?.();
      // Bug 原因：dispose 批量拒绝发生在调用方 await 之外（如 dispose 与在飞观测长轮询
      // 竞态），拒绝先于调用方任何处置被判 unhandledRejection（vitest 运行级失败，生产
      // 等价未处理拒绝崩溃）。dispose 引发的拒绝语义是"取消"，这里先挂 no-op catch；
      // 真实 awaiter 仍照常收到该 rejection，超时/abort 路径不受影响、照常上报。
      void pending.promise?.catch(() => undefined);
      pending.reject(error);
    }
    this.pending.clear();
    if (hadPending && !this.disposed) {
      this.pendingDrainedEmitter.fire();
    }
  }

  private deletePending(requestKey: string): void {
    const pending = this.pending.get(requestKey);
    if (!this.pending.delete(requestKey)) {
      return;
    }
    if (!pending?.observation && this.pendingOperationRequestCount === 0 && !this.disposed) {
      this.pendingDrainedEmitter.fire();
    }
  }

  private disposeLocalResources(): void {
    this.rejectAll(new Error("ZCode Protocol client disposed"));
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this.storageStartup.dispose();
    this.notificationEmitter.dispose();
    this.requestEmitter.dispose();
    this.requestTimeoutEmitter.dispose();
    this.pendingDrainedEmitter.dispose();
    this.closeEmitter.dispose();
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error("ZCode Protocol client is disposed");
    }
  }
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { ProtocolRuntimeResources } from "../src/zcode-protocol/runtime-resources.js";
import { cleanupProtocolRuntime } from "../src/zcode-protocol/runtime-cleanup.js";
import { acquireProtocolStartupResource } from "../src/zcode-protocol/startup-resource.js";
import { PROTOCOL_CLIENT_REQUEST_ERROR_CODES } from "../src/zcode-protocol/server-types.js";
import { createFakeApp } from "./helpers/fake-zcode-app.js";
import type { Logger } from "@zcode/contracts";
import { createInMemorySessionEventStore } from "@zcode/adapters/storage";
import {
  zcodeProtocolErrorCodes,
  zcodeRuntimeAdmissionSealedReason,
} from "@zcode/shared";
import { ZCodeProtocolAgentServer } from "../src/zcode-protocol/server.js";

const telemetry = vi.hoisted(() => ({ shutdown: vi.fn(async () => {}) }));
vi.mock("@zcode/telemetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zcode/telemetry")>()),
  shutdownPreparedModelTelemetry: telemetry.shutdown,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

function fakeApp() {
  const close = vi.fn(async () => {});
  const app = createFakeApp(undefined, { close });
  app.runtime.beginShutdown = vi.fn();
  app.runtime.stopActiveForegroundExecution = vi.fn(() => ({ kind: "idle" }));
  return { app, close };
}

describe("protocol runtime resource ownership", () => {
  it.each(["desktop-continuous", "web-remote-replayable"])(
    "shutdown preserves the %s session without removal events",
    async (deliveryKind) => {
      const close = vi.fn(async () => {});
      const eventStore = createInMemorySessionEventStore();
      const deleteSession = vi.spyOn(eventStore, "deleteSession");
      const notifications: unknown[] = [];
      let sessionId = "";
      const server = new ZCodeProtocolAgentServer({
        createZCodeApp: (options) => {
          const app = createFakeApp(options, { close });
          sessionId = app.sessionId;
          app.runtime.beginShutdown = vi.fn();
          return app;
        },
        createSessionEventStore: () => eventStore,
        cwd: "/workspace/app",
      });
      server.setNotificationSink((message) => {
        if ("id" in message && message.method === "session/requestRuntimePreferences") {
          void server.handleMessage({
            id: message.id,
            result: { nativeSearchEnhancementsEnabled: false },
          });
        } else notifications.push(message);
      });
      const created = await server.handleMessage({
        id: "create",
        method: "session/create",
        params: {
          workspace: { workspacePath: "/workspace/app", workspaceKey: "/workspace/app" },
        },
      });
      expect(created, JSON.stringify(created)).toHaveProperty("result");
      const read = {
        id: "read",
        method: "session/read",
        params: { sessionId, deliveryKind },
      };
      const snapshot = await server.handleMessage(read);
      expect(snapshot, JSON.stringify(snapshot)).toHaveProperty("result");
      notifications.length = 0;
      await server.shutdown();
      server.disposeProjections();
      expect(close).toHaveBeenCalledOnce();
      expect(deleteSession).not.toHaveBeenCalled();
      expect(notifications).toEqual([]);
      await expect(server.handleMessage(read)).rejects.toThrow("stopping");
    },
  );

  it("interrupts a hung startup immediately and disposes its late result", async () => {
    const controller = new AbortController();
    const disposeLate = vi.fn();
    let finish!: (value: string) => void;
    const creating = acquireProtocolStartupResource({
      signal: controller.signal,
      logger: { warn: vi.fn() } as unknown as Logger,
      create: () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
      disposeLate,
    });
    await Promise.resolve();
    controller.abort(new Error("parent gone"));
    await expect(creating).rejects.toThrow("parent gone");
    finish("late store");
    await vi.waitFor(() => expect(disposeLate).toHaveBeenCalledExactlyOnceWith("late store"));
  });

  it("stops foreground execution and closes each app once, including transient apps", async () => {
    const first = fakeApp();
    const second = fakeApp();
    const factory = vi.fn().mockResolvedValueOnce(first.app).mockResolvedValueOnce(second.app);
    const resources = new ProtocolRuntimeResources(factory);
    const app = await resources.create();
    await resources.create();
    await Promise.all([resources.close(), resources.close(), app.close?.()]);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
    expect(first.app.runtime.beginShutdown).toHaveBeenCalledOnce();
    expect(second.app.runtime.stopActiveForegroundExecution).toHaveBeenCalledOnce();
    await expect(resources.create()).rejects.toThrow("stopping");
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("closes a late app from an already accepted creation and rejects publication", async () => {
    const { app, close } = fakeApp();
    let resolve!: (value: typeof app) => void;
    const resources = new ProtocolRuntimeResources(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const creating = resources.create();
    const rejected = expect(creating).rejects.toThrow("stopping");
    await resources.close();
    resolve(app);
    await rejected;
    expect(close).toHaveBeenCalledOnce();
    expect(app.runtime.stopActiveForegroundExecution).toHaveBeenCalledOnce();
  });

  it("does not retain an app that was already closed normally", async () => {
    const { app, close } = fakeApp();
    const resources = new ProtocolRuntimeResources(async () => app);
    await resources.create();
    await app.close?.();
    await resources.close();
    expect(close).toHaveBeenCalledOnce();
    expect(app.runtime.beginShutdown).not.toHaveBeenCalled();
  });

  it("shares one deadline and still attempts later owners when an earlier close hangs", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const cleanup = cleanupProtocolRuntime({
      logger: { warn: vi.fn() } as unknown as Logger,
      deadlineAt: Date.now() + 450,
      server: {
        shutdown: () => {
          order.push("apps");
          return new Promise(() => {});
        },
        disposeProjections: () => {
          order.push("projections");
        },
      },
      mcpPort: {
        close: async () => {
          order.push("mcp");
          throw new Error("closed");
        },
      },
      mcpConnectionPool: {
        close: () => {
          order.push("pool");
          return new Promise(() => {});
        },
      },
      providerRegistryRuntime: {
        dispose: () => {
          order.push("registry");
        },
      },
    });
    let completed = false;
    void cleanup.then(() => {
      completed = true;
    });
    await vi.advanceTimersByTimeAsync(451);
    expect(completed).toBe(true);
    expect(order).toEqual(["apps", "projections", "mcp", "pool", "registry"]);
    expect(telemetry.shutdown).toHaveBeenCalledOnce();
    await cleanup;
  });
});

describe("runtime process idle safety", () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  it("uses a stable admission-only error distinct from business busy rejections", () => {
    // 既有 server 的业务 busy/read-only 也用 -32010；封板码必须唯一，Host 才敢重试。
    expect(zcodeProtocolErrorCodes.runtimePreparingShutdown).not.toBe(-32010);
    expect(zcodeRuntimeAdmissionSealedReason).toBe("runtimeAdmissionSealed");
  });

  it("requires a continuous idle window before sealing admission", async () => {
    const server = new ZCodeProtocolAgentServer({
      createZCodeApp: async () => fakeApp().app,
      cwd: "/workspace",
    });
    try {
      const first = await server.handleMessage({
        id: "prepare-1",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(first).toMatchObject({
        id: "prepare-1",
        result: { safe: false, blockers: [] },
      });
      expect((first as { result: { idleSinceAt?: number; retryAfterMs?: number } }).result)
        .toMatchObject({
          idleSinceAt: expect.any(Number),
          retryAfterMs: expect.any(Number),
        });

      // prepare 自身是只读探测，不能重置 candidate；未满窗口仍不能封板。
      const second = await server.handleMessage({
        id: "prepare-2",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(second).toMatchObject({ result: { safe: false, blockers: [] } });

      await sleep(30);
      const sealed = await server.handleMessage({
        id: "prepare-3",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(sealed).toMatchObject({ result: { safe: true, blockers: [] } });

      const rejected = await server.handleMessage({
        id: "create",
        method: "session/create",
        params: {
          workspace: { workspacePath: "/workspace", workspaceKey: "/workspace" },
        },
      });
      expect(rejected).toMatchObject({
        id: "create",
        error: {
          code: zcodeProtocolErrorCodes.runtimePreparingShutdown,
          data: { reason: zcodeRuntimeAdmissionSealedReason },
        },
      });

      // 封板是幂等的；Host 的重复探测不会产生副作用。
      const again = await server.handleMessage({
        id: "prepare-again",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(again).toMatchObject({ result: { safe: true, blockers: [] } });
    } finally {
      await server.shutdown();
    }
  });

  it("keeps admission open when a resident session blocks idle reclamation", async () => {
    const server = new ZCodeProtocolAgentServer({
      createZCodeApp: async () => fakeApp().app,
      createSessionEventStore: () => createInMemorySessionEventStore(),
      cwd: "/workspace",
    });
    try {
      const created = await server.handleMessage({
        id: "create",
        method: "session/create",
        params: {
          workspace: { workspacePath: "/workspace", workspaceKey: "/workspace" },
        },
      });
      expect(created, JSON.stringify(created)).toHaveProperty("result");

      const blocked = await server.handleMessage({
        id: "prepare",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(blocked).toMatchObject({
        id: "prepare",
        result: { safe: false },
      });
      expect((blocked as { result: { blockers: string[] } }).result.blockers).toEqual(
        expect.arrayContaining(["residentSessions"]),
      );

      // safe=false 时不能封板：现有会话读取仍必须成功。
      const read = await server.handleMessage({
        id: "read",
        method: "runtime/capabilities",
        params: {},
      });
      expect(read, JSON.stringify(read)).toHaveProperty("result");
    } finally {
      await server.shutdown();
    }
  });

  it("reports MCP and startup work as blockers until they settle", async () => {
    let mcpBlocking = true;
    let startupBlocking = true;
    const server = new ZCodeProtocolAgentServer({
      createZCodeApp: async () => fakeApp().app,
      cwd: "/workspace",
      hasMcpIdleBlockingWork: () => mcpBlocking,
      hasStartupIdleBlockingWork: () => startupBlocking,
    });
    try {
      const first = await server.handleMessage({
        id: "prepare-1",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(first).toMatchObject({ result: { safe: false } });
      expect((first as { result: { blockers: string[] } }).result.blockers).toEqual(
        expect.arrayContaining(["mcpOperations", "startupWork"]),
      );

      mcpBlocking = false;
      const second = await server.handleMessage({
        id: "prepare-2",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(second).toMatchObject({ result: { safe: false, blockers: ["startupWork"] } });

      startupBlocking = false;
      const third = await server.handleMessage({
        id: "prepare-3",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(third).toMatchObject({ result: { safe: false, blockers: [] } });

      await sleep(30);
      const sealed = await server.handleMessage({
        id: "prepare-4",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(sealed).toMatchObject({ id: "prepare-4", result: { safe: true, blockers: [] } });
    } finally {
      await server.shutdown();
    }
  });

  it("treats a process-level operation lease as a blocker", async () => {
    const server = new ZCodeProtocolAgentServer({
      createZCodeApp: async () => fakeApp().app,
      cwd: "/workspace",
    });
    const context = (
      server as unknown as {
        context: { sessionResidentPool: { acquireOperation(): Promise<() => void> } };
      }
    ).context;
    try {
      const release = await context.sessionResidentPool.acquireOperation();
      try {
        const blocked = await server.handleMessage({
          id: "prepare",
          method: "runtime/prepareShutdown",
          params: { idleTimeoutMs: 20 },
        });
        expect(blocked).toMatchObject({ result: { safe: false } });
        expect((blocked as { result: { blockers: string[] } }).result.blockers).toContain(
          "protocolOperations",
        );
      } finally {
        release();
      }

      const pendingIdle = await server.handleMessage({
        id: "prepare-after-release",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(pendingIdle).toMatchObject({ result: { safe: false, blockers: [] } });

      await sleep(30);
      const sealed = await server.handleMessage({
        id: "prepare-sealed",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 20 },
      });
      expect(sealed).toMatchObject({ result: { safe: true, blockers: [] } });
    } finally {
      await server.shutdown();
    }
  });

  it("resets the continuous idle window on a new business request", async () => {
    const server = new ZCodeProtocolAgentServer({
      createZCodeApp: async () => fakeApp().app,
      cwd: "/workspace",
    });
    try {
      const first = await server.handleMessage({
        id: "prepare-1",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 100 },
      });
      expect(first).toMatchObject({ result: { safe: false, blockers: [] } });

      await sleep(60);
      // 业务请求 admission 必须打断连续空闲，即使它很快完成。
      const business = await server.handleMessage({
        id: "capabilities",
        method: "runtime/capabilities",
        params: {},
      });
      expect(business).toHaveProperty("result");

      await sleep(60);
      const notYet = await server.handleMessage({
        id: "prepare-2",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 100 },
      });
      expect(notYet).toMatchObject({ result: { safe: false, blockers: [] } });

      await sleep(60);
      const sealed = await server.handleMessage({
        id: "prepare-3",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 100 },
      });
      expect(sealed).toMatchObject({ result: { safe: true, blockers: [] } });
    } finally {
      await server.shutdown();
    }
  });

  it("keeps protocol requests fail-closed when idle blocker facts throw", async () => {
    const server = new ZCodeProtocolAgentServer({
      createZCodeApp: async () => fakeApp().app,
      cwd: "/workspace",
      hasMcpIdleBlockingWork: () => {
        throw new Error("blocker source failed");
      },
    });
    try {
      // 业务请求结束后的 finally refresh 不能把已完成的请求判成传输失败。
      const capabilities = await server.handleMessage({
        id: "capabilities",
        method: "runtime/capabilities",
        params: {},
      });
      expect(capabilities).toHaveProperty("result");

      // 读不到保护事实时必须报错保留进程；不能把未知当成空闲而返回 safe:true。
      const prepare = await server.handleMessage({
        id: "prepare",
        method: "runtime/prepareShutdown",
        params: { idleTimeoutMs: 1 },
      });
      expect(prepare).toMatchObject({ id: "prepare", error: expect.any(Object) });
      expect(prepare).not.toHaveProperty("result");

      // refresh 已吞掉事实读取异常，后续业务请求仍可正常结算。
      const after = await server.handleMessage({
        id: "after",
        method: "runtime/capabilities",
        params: {},
      });
      expect(after).toHaveProperty("result");
    } finally {
      vi.useRealTimers();
      await server.shutdown();
    }
  });

  it("settles reverse request timeouts when idle blocker facts throw during cleanup", async () => {
    vi.useFakeTimers();
    const server = new ZCodeProtocolAgentServer({
      createZCodeApp: async () => fakeApp().app,
      cwd: "/workspace",
      hasMcpIdleBlockingWork: () => {
        throw new Error("blocker source failed");
      },
    });
    try {
      server.setNotificationSink(() => undefined);
      const context = (
        server as unknown as {
          context: {
            requestClient(
              method: string,
              params: unknown,
              resultSchema: { parse(input: unknown): unknown },
              options: { timeoutMs: number },
            ): Promise<unknown>;
          };
        }
      ).context;
      const pending = context.requestClient(
        "runtime/capabilities",
        {},
        { parse: (input) => input },
        { timeoutMs: 5 },
      );
      // 修复前 refresh 在 cleanup 中抛错会抢在 reject 之前，Promise 永不结算。
      const timedOut = expect(pending).rejects.toMatchObject({
        code: PROTOCOL_CLIENT_REQUEST_ERROR_CODES.timedOut,
      });
      await vi.advanceTimersByTimeAsync(6);
      await timedOut;
    } finally {
      vi.useRealTimers();
      await server.shutdown();
    }
  });
});

describe("session lifecycle shutdown reentry", () => {
  it("reserves the shutdown promise before synchronous abort listeners reenter", async () => {
    const { app } = fakeApp();
    const controller = new AbortController();
    const server = new ZCodeProtocolAgentServer({
      createZCodeApp: async () => app,
      cwd: "/workspace",
    });
    const context = (server as unknown as { context: { sessions: Map<string, unknown> } }).context;
    context.sessions.set(app.sessionId, {
      app,
      activeAbortController: controller,
      unsubscribe: () => {},
    });
    let nested: Promise<void> | undefined;
    controller.signal.addEventListener("abort", () => {
      nested = server.shutdown();
    });
    const closing = server.shutdown();
    expect(nested).toBe(closing);
    await closing;
  });
});

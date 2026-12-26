// 真实 transport 回归：真实 stdio 子进程与 loopback HTTP MCP server，不使用 fake adapter。
// 只验证 pool observer 与真实 adapter 的共享启动任务；所有写入放在工作树隔离目录。
import type { McpCatalogToolDescriptor, McpServerConfig } from "@zcode/contracts";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpAdapter } from "../src/mcp/index.js";
import { createMcpConnectionPool } from "../src/mcp/pool.js";
import { startControlledHttpMcpServer } from "./fixtures/controlled-http-mcp-server.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");
// 数据根不固定本轮批次日期目录，与 mcp-docs-idle 同一约定，落在工作树隔离目录内。
const REAL_TRANSPORT_ROOT = join(REPO_ROOT, ".zcodium-validation", "mcp-real");
const STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "on-demand-gated-stdio-server.mjs");
const SERVER_NAME = "docs";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "real transport cleanup failed");
});

async function createIsolatedDir(label: string): Promise<{
  dir: string;
  env: NodeJS.ProcessEnv;
}> {
  const dir = join(
    REAL_TRANSPORT_ROOT,
    `${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const home = join(dir, "home");
  const appData = join(dir, "appdata");
  const localAppData = join(dir, "localappdata");
  const temp = join(dir, "temp");
  const storage = join(dir, "storage");
  await Promise.all(
    [home, appData, localAppData, temp, storage].map((path) => mkdir(path, { recursive: true })),
  );
  // Windows 上刚退出的 stdio 子进程可能短暂持有工作目录句柄，清理按 EBUSY 重试。
  cleanups.push(() => rm(dir, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 }));
  return {
    dir,
    env: {
      ...process.env,
      APPDATA: appData,
      HOME: home,
      LOCALAPPDATA: localAppData,
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
      USERPROFILE: home,
      ZCODE_STORAGE_DIR: storage,
    },
  };
}

function onDemandConfig(
  config: Omit<McpServerConfig, "activation" | "staticToolCatalog">,
): McpServerConfig {
  const catalogTool: McpCatalogToolDescriptor = {
    serverName: SERVER_NAME,
    toolName: "ping",
    name: `mcp__${SERVER_NAME}__ping`,
    description: "gated ping",
    inputSchema: { type: "object", properties: {} },
    visibility: ["model", "app"],
  };
  return {
    ...config,
    activation: "on-demand",
    staticToolCatalog: {
      key: `${SERVER_NAME}@real-transport`,
      tools: [catalogTool],
    },
  } as McpServerConfig;
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const startedAt = Date.now();
  while (!(await check())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`Timed out: ${label}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

async function readPids(path: string): Promise<number[]> {
  try {
    return (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function createPool(
  env: NodeJS.ProcessEnv,
  options: { onDemandIdleMs: number },
): {
  adapterCount: () => number;
  pool: ReturnType<typeof createMcpConnectionPool>;
} {
  let adapterCount = 0;
  const pool = createMcpConnectionPool({
    createAdapter: () => {
      adapterCount += 1;
      return createMcpAdapter({ env });
    },
    idleGraceMs: 0,
    onDemandIdleMs: options.onDemandIdleMs,
  });
  cleanups.push(() => pool.close());
  return { adapterCount: () => adapterCount, pool };
}

describe("on-demand pool with real transports", () => {
  it("follows the same real stdio shared handshake after the first caller cancels, then reuses/reclaims it", async () => {
    const { dir, env } = await createIsolatedDir("stdio-cancel");
    const gatePath = join(dir, "gate");
    const pidPath = join(dir, "pids.log");
    const { adapterCount, pool } = createPool(env, { onDemandIdleMs: 200 });
    const leaseA = pool.acquireLease({ sessionId: "stdio-A" });
    const leaseB = pool.acquireLease({ sessionId: "stdio-B" });
    cleanups.push(() => leaseA.close());
    cleanups.push(() => leaseB.close());

    const config = onDemandConfig({
      args: [STDIO_FIXTURE],
      command: process.execPath,
      env: { MCP_GATE_PATH: gatePath, MCP_PID_PATH: pidPath },
      isolation: "workspace",
      protocolVersion: "legacy",
      timeoutMs: 5_000,
      type: "stdio",
    });
    const scope = {
      deferredServerNames: [SERVER_NAME],
      workingDirectory: dir,
      workspaceIdentity: "real-stdio-workspace",
    };
    await leaseA.connectConfiguredServers({ [SERVER_NAME]: config }, scope);
    await leaseB.connectConfiguredServers({ [SERVER_NAME]: config }, scope);

    const controller = new AbortController();
    const first = leaseA.callTool(
      { serverName: SERVER_NAME, toolName: "ping" },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort(new Error("caller cancelled"));
    await expect(first).rejects.toThrow("caller cancelled");
    await waitUntil(async () => (await readPids(pidPath)).length === 1, "stdio child spawned");
    expect(pool.hasIdleBlockingWork()).toBe(true);

    // 另一个 lease 在共享握手仍阻塞时进入；不能 spawn 第二个 MCP 进程。
    const second = leaseB.callTool({ serverName: SERVER_NAME, toolName: "ping" });
    const beforeGate = await Promise.race([
      second.then(() => "settled" as const),
      new Promise<"pending">((resolveWait) => setTimeout(() => resolveWait("pending"), 100)),
    ]);
    expect(beforeGate).toBe("pending");
    expect((await readPids(pidPath)).length).toBe(1);

    await writeFile(gatePath, "go\n");
    await expect(second).resolves.toMatchObject({
      content: [{ text: "pong", type: "text" }],
    });
    expect((await readPids(pidPath)).length).toBe(1);
    expect(adapterCount()).toBe(1);
    const [pid] = await readPids(pidPath);
    expect(pid).toBeDefined();
    console.info(`[mcp-real] stdio shared pid=${pid} spawns=1 reuse=1 initializations=1 tool=pong`);

    // 空闲回收关闭真实子进程；下一调用重新 spawn 并透明成功。
    await waitUntil(() => pool.stats().activeConnections === 0, "stdio idle release");
    await waitUntil(() => !isProcessAlive(pid!), "stdio child exit");
    await expect(
      leaseA.callTool({ serverName: SERVER_NAME, toolName: "ping" }),
    ).resolves.toMatchObject({ content: [{ text: "pong", type: "text" }] });
    expect((await readPids(pidPath)).length).toBe(2);
    expect(adapterCount()).toBe(2);
    console.info(
      `[mcp-real] stdio idle-exit pid=${pid} reconnect-pid=${(await readPids(pidPath))[1]}`,
    );
  }, 15_000);

  it("reclaims a real stdio late failure after idle and reconnects", async () => {
    const { dir, env } = await createIsolatedDir("stdio-failure");
    const gatePath = join(dir, "gate");
    const pidPath = join(dir, "pids.log");
    const failedOncePath = join(dir, "failed-once");
    const { pool } = createPool(env, { onDemandIdleMs: 200 });
    const lease = pool.acquireLease({ sessionId: "stdio-failure" });
    cleanups.push(() => lease.close());

    const config = onDemandConfig({
      args: [STDIO_FIXTURE],
      command: process.execPath,
      env: {
        MCP_FAIL_ONCE_PATH: failedOncePath,
        MCP_GATE_PATH: gatePath,
        MCP_PID_PATH: pidPath,
      },
      isolation: "workspace",
      protocolVersion: "legacy",
      timeoutMs: 5_000,
      type: "stdio",
    });
    await lease.connectConfiguredServers(
      { [SERVER_NAME]: config },
      {
        deferredServerNames: [SERVER_NAME],
        workingDirectory: dir,
        workspaceIdentity: "real-stdio-failure",
      },
    );

    const controller = new AbortController();
    const first = lease.callTool(
      { serverName: SERVER_NAME, toolName: "ping" },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort(new Error("caller cancelled"));
    await expect(first).rejects.toThrow("caller cancelled");
    await waitUntil(
      async () => (await readPids(pidPath)).length === 1,
      "stdio failing child spawned",
    );
    expect(pool.hasIdleBlockingWork()).toBe(true);

    await writeFile(gatePath, "go\n");
    await waitUntil(
      () => lease.getToolSnapshot()[SERVER_NAME]?.status.status === "failed",
      "stdio connection failed",
    );
    await waitUntil(() => pool.stats().activeConnections === 0, "failed stdio idle release");
    await waitUntil(async () => {
      const [pid] = await readPids(pidPath);
      return pid !== undefined && !isProcessAlive(pid);
    }, "failed stdio child exit");

    await expect(
      lease.callTool({ serverName: SERVER_NAME, toolName: "ping" }),
    ).resolves.toMatchObject({ content: [{ text: "pong", type: "text" }] });
    expect((await readPids(pidPath)).length).toBe(2);
    console.info(
      `[mcp-real] stdio late-failure pids=${(await readPids(pidPath)).join(",")} reconnect=ok`,
    );
  }, 15_000);

  it("keeps a real stdio entry while elicitation is pending after the caller cancels", async () => {
    const { dir, env } = await createIsolatedDir("stdio-elicitation");
    const pidPath = join(dir, "pids.log");
    const elicitOncePath = join(dir, "elicited-once");
    const elicitationEntered = Promise.withResolvers<void>();
    const releaseElicitation = Promise.withResolvers<void>();
    const adapter = createMcpAdapter({
      env,
      elicitation: {
        requestElicitation: async () => {
          elicitationEntered.resolve();
          await releaseElicitation.promise;
          return { action: "accept", content: { confirmed: true } };
        },
      },
    });
    const pool = createMcpConnectionPool({
      createAdapter: () => adapter,
      idleGraceMs: 0,
      onDemandIdleMs: 150,
    });
    cleanups.push(() => pool.close());
    const lease = pool.acquireLease({ sessionId: "stdio-elicitation" });
    cleanups.push(() => lease.close());

    const config = onDemandConfig({
      args: [STDIO_FIXTURE],
      command: process.execPath,
      env: { MCP_ELICIT_ONCE_PATH: elicitOncePath, MCP_PID_PATH: pidPath },
      isolation: "workspace",
      protocolVersion: "legacy",
      timeoutMs: 5_000,
      type: "stdio",
    });
    await lease.connectConfiguredServers(
      { [SERVER_NAME]: config },
      {
        deferredServerNames: [SERVER_NAME],
        workingDirectory: dir,
        workspaceIdentity: "real-stdio-elicitation",
      },
    );

    const controller = new AbortController();
    const call = lease
      .callTool({ serverName: SERVER_NAME, toolName: "ping" }, { signal: controller.signal })
      .catch((error: unknown) => error);
    await elicitationEntered.promise;
    controller.abort(new Error("caller cancelled"));
    await call;
    expect(pool.hasIdleBlockingWork()).toBe(true);

    // 调用已结束，但宿主尚未回答 elicitation：idle 检查必须续期，不能关闭真实进程。
    await new Promise((resolveWait) => setTimeout(resolveWait, 450));
    expect(pool.stats().activeConnections).toBe(1);
    const [pid] = await readPids(pidPath);
    expect(pid).toBeDefined();
    expect(isProcessAlive(pid!)).toBe(true);

    releaseElicitation.resolve();
    await waitUntil(() => pool.stats().activeConnections === 0, "elicitation idle release");
    await waitUntil(() => !isProcessAlive(pid!), "elicitation child exit");
    console.info(`[mcp-real] stdio elicitation pid=${pid} pending=protected then-released`);
  }, 15_000);

  it("keeps a real HTTP subscription protected after a cancelled activation, then releases it", async () => {
    const { dir, env } = await createIsolatedDir("http-subscription");
    const initializeEntered = Promise.withResolvers<void>();
    const releaseInitialize = Promise.withResolvers<void>();
    const server = await startControlledHttpMcpServer({
      onInitialize: async (count) => {
        if (count === 1) {
          initializeEntered.resolve();
          await releaseInitialize.promise;
        }
      },
      sessionCheck: true,
    });
    cleanups.push(() => server.close());
    const { adapterCount, pool } = createPool(env, { onDemandIdleMs: 200 });
    const leaseA = pool.acquireLease({ sessionId: "http-A" });
    const leaseB = pool.acquireLease({ sessionId: "http-B" });
    cleanups.push(() => leaseA.close());
    cleanups.push(() => leaseB.close());

    const config = onDemandConfig({
      isolation: "workspace",
      protocolVersion: "legacy",
      timeoutMs: 5_000,
      type: "http",
      url: server.url,
    });
    const scope = {
      deferredServerNames: [SERVER_NAME],
      workingDirectory: dir,
      workspaceIdentity: "real-http-subscription",
    };
    await leaseA.connectConfiguredServers({ [SERVER_NAME]: config }, scope);
    await leaseB.connectConfiguredServers({ [SERVER_NAME]: config }, scope);

    const controller = new AbortController();
    const first = leaseA.callTool(
      { serverName: SERVER_NAME, toolName: "ping" },
      { signal: controller.signal },
    );
    await initializeEntered.promise;
    controller.abort(new Error("caller cancelled"));
    await expect(first).rejects.toThrow("caller cancelled");
    expect(pool.hasIdleBlockingWork()).toBe(true);
    expect(server.stats.initializations).toBe(1);

    const second = leaseB.callTool({ serverName: SERVER_NAME, toolName: "ping" });
    releaseInitialize.resolve();
    await expect(second).resolves.toMatchObject({ content: [{ text: "ok:ping" }] });
    expect(server.stats.initializations).toBe(1);
    expect(adapterCount()).toBe(1);

    const subscription = {
      serverName: SERVER_NAME,
      subscriberKey: "real-http|1",
      uri: "test://subscription",
    };
    await leaseA.subscribeResource!(subscription);
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    expect(pool.stats().activeConnections).toBe(1);
    expect(leaseA.getToolSnapshot()[SERVER_NAME]?.status.status).toBe("connected");

    await leaseA.unsubscribeResource!(subscription);
    await waitUntil(() => pool.stats().activeConnections === 0, "http idle release");
    console.info(
      `[mcp-real] http initializations=${server.stats.initializations} tools=${server.stats.executed.ping ?? 0} subscription=protected-then-released`,
    );
  }, 15_000);

  it("does not let a late result from an old HTTP generation refresh the new entry idle window", async () => {
    const { dir, env } = await createIsolatedDir("http-generation");
    const oldInitializeEntered = Promise.withResolvers<void>();
    const releaseOldInitialize = Promise.withResolvers<void>();
    const oldServer = await startControlledHttpMcpServer({
      onInitialize: async (count) => {
        if (count === 1) {
          oldInitializeEntered.resolve();
          await releaseOldInitialize.promise;
        }
      },
      sessionCheck: true,
    });
    const newServer = await startControlledHttpMcpServer({ sessionCheck: true });
    cleanups.push(() => oldServer.close());
    cleanups.push(() => newServer.close());
    const { pool } = createPool(env, { onDemandIdleMs: 1_000 });
    const leaseA = pool.acquireLease({ sessionId: "generation-A" });
    const leaseB = pool.acquireLease({ sessionId: "generation-B" });
    cleanups.push(() => leaseA.close());
    cleanups.push(() => leaseB.close());

    const oldConfig = onDemandConfig({
      isolation: "workspace",
      protocolVersion: "legacy",
      timeoutMs: 5_000,
      type: "http",
      url: oldServer.url,
    });
    const newConfig = onDemandConfig({
      isolation: "workspace",
      protocolVersion: "legacy",
      timeoutMs: 5_000,
      type: "http",
      url: newServer.url,
    });
    const scope = {
      deferredServerNames: [SERVER_NAME],
      workingDirectory: dir,
      workspaceIdentity: "real-http-generation",
    };
    await leaseA.connectConfiguredServers({ [SERVER_NAME]: oldConfig }, scope);
    await leaseB.connectConfiguredServers({ [SERVER_NAME]: oldConfig }, scope);

    // A 取消后启动旧连接；B 也登记旧 entry，保证 A 换代时旧任务仍存活。
    const controllerA = new AbortController();
    const firstA = leaseA.callTool(
      { serverName: SERVER_NAME, toolName: "ping" },
      { signal: controllerA.signal },
    );
    await oldInitializeEntered.promise;
    const controllerB = new AbortController();
    const firstB = leaseB.callTool(
      { serverName: SERVER_NAME, toolName: "ping" },
      { signal: controllerB.signal },
    );
    await Promise.resolve();
    controllerB.abort(new Error("second caller cancelled"));
    controllerA.abort(new Error("first caller cancelled"));
    await expect(firstA).rejects.toThrow("first caller cancelled");
    await expect(firstB).rejects.toThrow("second caller cancelled");

    // A 换到新 URL；旧 entry 仍被 B 持有，旧初始化任务继续等待。
    await leaseA.connectConfiguredServers({ [SERVER_NAME]: newConfig }, scope);
    await expect(
      leaseA.callTool({ serverName: SERVER_NAME, toolName: "ping" }),
    ).resolves.toMatchObject({ content: [{ text: "ok:ping" }] });
    expect(newServer.stats.initializations).toBe(1);

    // 新 entry 的 idle 窗口已过 600ms；此时旧 observer 才收口，不能把它续到 1s 之后。
    await new Promise((resolveWait) => setTimeout(resolveWait, 600));
    releaseOldInitialize.resolve();
    await new Promise((resolveWait) => setTimeout(resolveWait, 600));
    expect(leaseA.getToolSnapshot()[SERVER_NAME]).toBeUndefined();
    console.info(
      `[mcp-real] http generation old-init=${oldServer.stats.initializations} new-init=${newServer.stats.initializations} old-late-result=no-touch`,
    );
  }, 15_000);
});

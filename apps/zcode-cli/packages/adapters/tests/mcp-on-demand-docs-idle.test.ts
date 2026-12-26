// 四文档按需 server 生产默认 5min 实钟回归（显式运行，默认单测跳过）。
//
// 复用源码 pool（../src/mcp/pool）与 documents-plugin 现有 dist server，不构建 CLI、
// 不启动桌面。轮询模式是 viewer panel 的真实协议行为：open_document 首调按需启动；
// 面板可见期间每 4s 调 check_document（canonical inputSchema 为必填 path，与
// office-runtime/ui/main.tsx 的真实轮询间隔一致）；跨过生产默认 5min 空闲窗口
// （不注入 onDemandIdleMs）连接必须存活；停止轮询后按 mcp.pool.on_demand.idle 释放；
// 下一次 check_document 透明重连成功。
// 进程证据不使用 adapter 实例计数代替：adapter 日志的 mcp.server.connected /
// mcp.server.closed 携带最终会话 transport 的 mcpTransportPid（auto 协商 probe 子进程
// 另有独立进程，不计入这些断言），配合 process.kill(pid,0) 断言 release 前 alive、
// release 后 dead、重连为不同 PID。
// 这是协议级验收：被保护的是真实 documents dist server 进程与 pool 按需生命周期，
// 不代表真实 UI viewer 验收。
//
// 门禁 env（已在 apps/zcode-cli/docs/design/v2/mcp.md 原位登记用途/优先级/失败行为）：
// ZCODE_TEST_MCP_DOCS_IDLE=1 才运行（真实时钟 ~11min）。数据根不固定日期目录：显式
// 参数优先，复用仓库既有 artifact 根约定 ZCODE_E2E_ARTIFACT_DIR（取 <该目录>/mcp-docs-idle），
// 未提供时回退 repo 内
// .zcodium-validation/mcp-docs-idle；两种来源都必须落在获准工作树内并通过公开路径守卫
// （containment + 逐级链接/重解析点校验）。清理只删除本轮创建的 owned run 目录，删除前
// 完整重验祖先链；小型净化证据固定写 <数据根>/artifacts/docs-idle-evidence.json（run
// 目录之外，成功与失败都写，不被清理清空）。
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  Logger,
  McpCatalogToolDescriptor,
  McpServerConfig,
  McpStaticToolCatalog,
  McpToolCallResult,
} from "@zcode/contracts";
import { createMcpAdapter } from "../src/mcp/index.js";
import { createMcpConnectionPool } from "../src/mcp/pool.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");
const DOCS_DIST_SERVER = join(REPO_ROOT, "apps/zcode-cli/packages/documents-plugin/dist/server.mjs");
const CANONICAL_CATALOG = join(
  REPO_ROOT,
  "apps/zcode-cli/packages/documents-plugin/tool-catalog.json",
);
const OFFICE_FIXTURE_DOC = join(
  REPO_ROOT,
  "apps/zcode-cli/packages/office-runtime/fixtures/report.docx",
);
const SERVER_NAME = "docs";
const VIEWER_POLL_INTERVAL_MS = 4_000;
// 面板在途保护窗口：默认 5min + 轮询节拍余量，证明整段窗口连接都活着。
const PROTECT_WINDOW_MS = 5 * 60_000 + 15_000;
// 停止轮询后的释放窗口：默认 5min + 事件判定余量。
const RELEASE_WINDOW_MS = 5 * 60_000 + 45_000;
const RELEASE_FLOOR_MS = 295_000;

const enabled = process.env.ZCODE_TEST_MCP_DOCS_IDLE === "1";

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
  if (failures.length > 0) throw new AggregateError(failures, "docs idle cleanup failed");
});

interface CapturedLog {
  message: string;
  facts: Record<string, unknown>;
}

function createCaptureLogger(sink: CapturedLog[]): Logger {
  const record = (message: string, context?: Record<string, unknown>) => {
    sink.push({ message, facts: context ?? {} });
  };
  const logger: Logger = {
    debug: (message, context) => record(message, context),
    info: (message, context) => record(message, context),
    warn: (message, context) => record(message, context),
    error: (message) => record(message),
    child: () => logger,
  };
  return logger;
}

/**
 * 逐级（从 REPO_ROOT 到 target，含数据根本身）检查不是链接/重解析点，且真实路径未越出
 * 获准工作树；尚不存在的段跳过（首次创建前）。resolve 与 cleanup 在删除/写入前都调用，
 * 缩小祖先链接被替换的窗口。
 */
function assertApprovedAncestors(target: string): void {
  let current = REPO_ROOT;
  const segments = relative(REPO_ROOT, target).split(/[\\/]/u);
  for (const segment of segments) {
    current = resolve(current, segment);
    if (!existsSync(current)) continue;
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(`docs idle approved path ancestor is a link: ${current}`);
    }
    if (realpathSync(current).toLowerCase() !== current.toLowerCase()) {
      throw new Error(`docs idle approved path ancestor resolves elsewhere: ${current}`);
    }
  }
}

/**
 * 数据根不固定日期目录：显式参数优先（复用仓库既有登记的 ZCODE_E2E_ARTIFACT_DIR
 * artifact 根约定，与桌面 e2e 同一变量），未提供时回退 repo 内
 * `.zcodium-validation/mcp-docs-idle`。两种来源都必须落在获准工作树（REPO_ROOT）内，
 * 并通过公开路径守卫；越界即拒绝启动，不放大写盘范围。
 */
function resolveApprovedDataRoot(): string {
  const explicit = process.env.ZCODE_E2E_ARTIFACT_DIR?.trim();
  const root = explicit
    ? resolve(explicit, "mcp-docs-idle")
    : resolve(REPO_ROOT, ".zcodium-validation", "mcp-docs-idle");
  const rel = relative(REPO_ROOT, root);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || resolve(REPO_ROOT, rel) !== root) {
    throw new Error("docs idle data root must stay inside the approved repo worktree");
  }
  assertApprovedAncestors(root);
  return root;
}

const APPROVED_DATA_ROOT = resolveApprovedDataRoot();

/** 数据根本身 containment 校验通过后，per-run 目录再走同一套守卫。 */
function resolveApprovedRunDir(label: string): string {
  const runDir = resolve(APPROVED_DATA_ROOT, `${label}-${process.pid}-${Date.now()}`);
  const rel = relative(APPROVED_DATA_ROOT, runDir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || resolve(APPROVED_DATA_ROOT, rel) !== runDir) {
    throw new Error(`docs idle run dir escapes approved root: ${label}`);
  }
  assertApprovedAncestors(runDir);
  return runDir;
}

/** 只清本轮 owned run 目录；删除前 containment + 完整祖先重验 + 自身非链接，防父目录链接被换。 */
async function cleanupOwnedRunDir(runDir: string): Promise<void> {
  const resolved = resolve(runDir);
  const rel = relative(APPROVED_DATA_ROOT, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("refuse to clean outside approved root");
  }
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("refuse to clean link or non-directory target");
  }
  assertApprovedAncestors(resolved);
  await rm(resolved, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 });
}

/**
 * 小型净化证据固定写 <数据根>/artifacts/docs-idle-evidence.json（run 目录之外，清理不
 * 触碰）：成功与失败都写；失败只记录截断后的 message，不含 URL/凭据/原始错误对象。
 * 证据写失败不改变测试结果。
 */
async function writeEvidence(payload: Record<string, unknown>): Promise<void> {
  try {
    const evidenceFile = resolve(APPROVED_DATA_ROOT, "artifacts", "docs-idle-evidence.json");
    const rel = relative(APPROVED_DATA_ROOT, evidenceFile);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("evidence file escapes approved root");
    }
    assertApprovedAncestors(evidenceFile);
    await mkdir(dirname(evidenceFile), { recursive: true });
    await writeFile(
      evidenceFile,
      `${JSON.stringify({ schemaVersion: 1, writtenAt: new Date().toISOString(), ...payload }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    // 证据是辅助产物，写失败不掩盖测试本身的结果。
  }
}

function sanitizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

/**
 * 子进程环境按 allowlist 重建，不 spread process.env：DB/data/config/证书类覆盖
 * （ZCODE_*、NODE_OPTIONS、代理、凭据等）一律不继承；HOME/存储/TEMP 全部固定在
 * 工作树隔离数据根内，只保留定位系统 DLL/可执行文件和区域设置所需变量。
 */
function buildStrictServerEnv(runDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "LANG",
    "LC_ALL",
  ]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return {
    ...env,
    HOME: runDir,
    USERPROFILE: runDir,
    APPDATA: join(runDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(runDir, "AppData", "Local"),
    TEMP: join(runDir, "temp"),
    TMP: join(runDir, "temp"),
    ZCODE_STORAGE_DIR: join(runDir, "storage"),
  };
}

/** 直接使用官方插件唯一 canonical 目录（tool-catalog.json），不手写工具描述。 */
function buildStaticToolCatalog(): McpStaticToolCatalog {
  const catalog = JSON.parse(readFileSync(CANONICAL_CATALOG, "utf8")) as {
    tools: Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      _meta?: { ui?: { visibility?: readonly ("model" | "app")[] } };
    }>;
  };
  return {
    key: `${SERVER_NAME}@docs-idle`,
    tools: catalog.tools.map(
      (tool): McpCatalogToolDescriptor => ({
        serverName: SERVER_NAME,
        toolName: tool.name,
        name: `mcp__${SERVER_NAME}__${tool.name}`,
        description: tool.description,
        inputSchema: tool.inputSchema,
        visibility: [...(tool._meta?.ui?.visibility ?? ["model"])],
      }),
    ),
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function connectedPids(logs: CapturedLog[]): number[] {
  return logs
    .filter((entry) => entry.facts["event"] === "mcp.server.connected")
    .map((entry) => entry.facts["mcpTransportPid"])
    .filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0);
}

/** 读取 MCP text block 文本（McpContentBlock 为 Record<string, unknown>，按形状收窄）。 */
function toolText(result: McpToolCallResult): string {
  const texts: string[] = [];
  for (const block of result.content) {
    const text = block["text"];
    if (block["type"] === "text" && typeof text === "string") texts.push(text);
  }
  return texts.join("");
}

/** 读取 structuredContent.path（check_document 契约：structured={path,revision}）。 */
function toolStructuredPath(result: McpToolCallResult): string {
  const structured = result.structuredContent;
  if (typeof structured !== "object" || structured === null || !("path" in structured)) return "";
  const path = structured["path"];
  return typeof path === "string" ? path : "";
}

describe.skipIf(!enabled)("documents on-demand server at production default 5min idle", () => {
  it(
    "keeps the real dist server alive under viewer polling past 5min, releases it after idle, then reconnects as a new process",
    async () => {
      const startedAt = Date.now();
      const evidence: Record<string, unknown> = {
        serverName: SERVER_NAME,
        protectWindowMs: PROTECT_WINDOW_MS,
        releaseWindowMs: RELEASE_WINDOW_MS,
      };
      try {
        await runDocsIdleScenario(evidence);
        evidence.outcome = "passed";
      } catch (error) {
        evidence.outcome = "failed";
        evidence.error = sanitizeError(error);
        throw error;
      } finally {
        evidence.elapsedMs = Date.now() - startedAt;
        await writeEvidence(evidence);
      }
    },
    15 * 60_000,
  );
});

/** 测试主体：时序与进程证据就地写入 evidence，异常向上抛出由 it 记录。 */
async function runDocsIdleScenario(evidence: Record<string, unknown>): Promise<void> {
  const runDir = resolveApprovedRunDir("run");
  const workspace = join(runDir, "workspace");
  for (const dir of [workspace, join(runDir, "temp"), join(runDir, "storage")]) {
    await mkdir(dir, { recursive: true });
  }
  await copyFile(OFFICE_FIXTURE_DOC, join(workspace, "report.docx"));
  cleanups.push(() => cleanupOwnedRunDir(runDir));

  const logs: CapturedLog[] = [];
  const logger = createCaptureLogger(logs);
  let adapterCount = 0;
  const pool = createMcpConnectionPool({
    // 不传 onDemandIdleMs：按需空闲阈值必须走生产默认 300000ms。
    createAdapter: () => {
      adapterCount += 1;
      return createMcpAdapter({ env: buildStrictServerEnv(runDir), logger });
    },
    idleGraceMs: 0,
    logger,
  });
  cleanups.push(() => pool.close());

  const lease = pool.acquireLease({ sessionId: "docs-viewer-poll" });
  cleanups.push(() => lease.close());
  // 与生产装配一致：canonical 目录 + activation on-demand，全部走公开类型，不用 as 收窄。
  const config: McpServerConfig = {
    type: "stdio",
    command: process.execPath,
    args: [DOCS_DIST_SERVER],
    env: { ZCODE_WORKSPACE_ROOT: workspace },
    isolation: "workspace",
    timeoutMs: 30_000,
    activation: "on-demand",
    staticToolCatalog: buildStaticToolCatalog(),
  };
  await lease.connectConfiguredServers(
    { [SERVER_NAME]: config },
    {
      // 当前公开 API：deferredServerNames 让按需 server 只登记配置不连接，首调才启动。
      deferredServerNames: [SERVER_NAME],
      workingDirectory: workspace,
      workspaceIdentity: "docs-idle-workspace",
    },
  );
  expect(adapterCount).toBe(0);
  expect(connectedPids(logs)).toHaveLength(0);

  // viewer 协议首调：open_document 按需启动真实 dist server 并返回大纲。
  const opened = await lease.callTool({
    serverName: SERVER_NAME,
    toolName: "open_document",
    arguments: { path: "report.docx" },
  });
  expect(adapterCount).toBe(1);
  expect(pool.stats().activeConnections).toBe(1);
  expect(JSON.stringify(opened.content)).toContain("report.docx");
  const connected = connectedPids(logs);
  expect(connected).toHaveLength(1);
  const firstPid = connected[0]!;
  expect(isProcessAlive(firstPid)).toBe(true);
  evidence.adapterSpawns = adapterCount;
  evidence.firstPid = firstPid;

  // 面板可见期轮询（4s，与真实 viewer panel 相同节奏）跨过整个默认 5min 窗口。
  // check_document 真实契约（office-runtime src/adapters/server.ts）：返回文档当前
  // revision（text=revision，structured={path,revision}），viewer 用它判断磁盘变化；
  // 断言的是 revision 非空、structured.path 指向被轮询文档、文件未变时 revision 稳定，
  // 而不是文本里包含文件名。
  let documentRevision = "";
  let structuredPathSeen = "";
  const protectStartedAt = Date.now();
  let polls = 0;
  while (Date.now() - protectStartedAt < PROTECT_WINDOW_MS) {
    await new Promise((resolveWait) => setTimeout(resolveWait, VIEWER_POLL_INTERVAL_MS));
    const revision = await lease.callTool({
      serverName: SERVER_NAME,
      toolName: "check_document",
      arguments: { path: "report.docx" },
    });
    polls += 1;
    const revisionText = toolText(revision);
    expect(revisionText.length).toBeGreaterThan(0);
    const structuredPath = toolStructuredPath(revision);
    expect(structuredPath).toContain("report.docx");
    if (documentRevision === "") {
      documentRevision = revisionText;
      structuredPathSeen = structuredPath;
    } else {
      expect(revisionText).toBe(documentRevision);
    }
  }
  evidence.documentRevision = documentRevision;
  evidence.structuredPath = structuredPathSeen;
  const protectElapsedMs = Date.now() - protectStartedAt;
  expect(polls).toBeGreaterThanOrEqual(PROTECT_WINDOW_MS / VIEWER_POLL_INTERVAL_MS - 2);
  // 在途保护：窗口结束时仍是同一真实进程，没有第二次 spawn，也没有按需空闲释放事件。
  expect(adapterCount).toBe(1);
  expect(pool.stats().activeConnections).toBe(1);
  expect(connectedPids(logs)).toEqual([firstPid]);
  expect(isProcessAlive(firstPid)).toBe(true);
  expect(
    logs.filter((entry) => entry.facts["event"] === "mcp.pool.on_demand.idle"),
  ).toHaveLength(0);
  evidence.polls = polls;
  evidence.protectElapsedMs = protectElapsedMs;

  // 停止轮询：生产默认 5min 后按需释放，真实 server 进程随之退出（非统计推断）。
  const releaseStartedAt = Date.now();
  let released = false;
  while (Date.now() - releaseStartedAt < RELEASE_WINDOW_MS) {
    if (
      logs.some((entry) => entry.facts["event"] === "mcp.pool.on_demand.idle") &&
      logs.some((entry) => entry.facts["event"] === "mcp.server.closed")
    ) {
      released = true;
      break;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
  }
  const releaseElapsedMs = Date.now() - releaseStartedAt;
  expect(released).toBe(true);
  expect(adapterCount).toBe(1);
  expect(pool.stats().activeConnections).toBe(0);
  const idleEvents = logs.filter(
    (entry) => entry.facts["event"] === "mcp.pool.on_demand.idle",
  );
  expect(idleEvents).toHaveLength(1);
  expect(idleEvents[0]!.facts).toMatchObject({
    event: "mcp.pool.on_demand.idle",
    mcpServerName: SERVER_NAME,
    idleMs: 300_000,
  });
  expect(releaseElapsedMs).toBeGreaterThanOrEqual(RELEASE_FLOOR_MS);
  // 真实进程退出证据：mcp.server.closed 记录同一 PID，且 kill(0) 确认进程已死。
  const closedEvents = logs.filter((entry) => entry.facts["event"] === "mcp.server.closed");
  expect(closedEvents).toHaveLength(1);
  expect(closedEvents[0]!.facts).toMatchObject({ mcpTransportPid: firstPid });
  expect(isProcessAlive(firstPid)).toBe(false);
  evidence.releaseElapsedMs = releaseElapsedMs;
  evidence.idleEvent = idleEvents[0]!.facts;
  evidence.closedEvent = closedEvents[0]!.facts;

  // 透明重连：释放后的下一次 check_document 重新按需拉起为新真实进程并成功；
  // 同一未变文件重开后 revision 必须一致，证明重连读到的是同一份文档。
  const reconnected = await lease.callTool({
    serverName: SERVER_NAME,
    toolName: "check_document",
    arguments: { path: "report.docx" },
  });
  expect(toolText(reconnected)).toBe(documentRevision);
  expect(toolStructuredPath(reconnected)).toContain("report.docx");
  const reconnectedPids = connectedPids(logs);
  expect(adapterCount).toBe(2);
  expect(pool.stats().activeConnections).toBe(1);
  expect(reconnectedPids).toHaveLength(2);
  const secondPid = reconnectedPids[1]!;
  expect(secondPid).not.toBe(firstPid);
  expect(isProcessAlive(secondPid)).toBe(true);
  evidence.secondPid = secondPid;
  evidence.adapterSpawns = adapterCount;
}

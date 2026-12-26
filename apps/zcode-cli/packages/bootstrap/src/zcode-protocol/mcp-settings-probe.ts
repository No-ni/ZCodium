import { createHash } from "node:crypto";
import type {
  McpConnectionSnapshot,
  McpConnectOptions,
  McpPort,
  McpServerConfig,
  McpServerStatus,
} from "@zcode/contracts";
import type {
  ZCodeMcpListProbeResult,
  ZCodeMcpListResult,
  zcodeMcpListParamsSchema,
} from "@zcode/shared";

const MCP_OAUTH_AUTHORIZATION_STATUS_WAIT_MS = 5_000;
const MCP_OAUTH_AUTHORIZATION_STATUS_POLL_MS = 100;

type Statuses = Record<string, McpServerStatus>;
type ProjectResult = (statuses: Statuses, probe?: ZCodeMcpListProbeResult) => ZCodeMcpListResult;

interface SettingsProbeLease {
  targetKey: string;
  port: McpPort;
  controller: AbortController;
  heldServers: Set<string>;
  revision: number;
  pending: boolean;
  completedAt?: string;
}

interface SettingsProbeConnection {
  raw: McpPort;
  targetKey: string;
  admission: symbol;
  includeProbeMetadata?: boolean;
  guard(port: McpPort, signal: AbortSignal): McpPort;
  servers: Record<string, McpServerConfig>;
  options: McpConnectOptions;
  readStatuses(port: McpPort): Promise<Statuses>;
  withReviews(statuses: Statuses): Promise<Statuses>;
  project: ProjectResult;
}

const settingsPorts = new WeakMap<McpPort, SettingsProbeLease>();
const settingsProbeAdmissions = new WeakMap<McpPort, symbol>();
const settingsProbeSnapshots = new WeakMap<McpPort, { targetKey: string; result: ZCodeMcpListResult }>();
// 设置 lease 的替换、连接登记和释放共用队列；OAuth 等待留在队列外。
const settingsPortTails = new WeakMap<McpPort, Promise<void>>();

export function getSettingsProbeTargetKey({
  workspace,
  mcpServers,
  includeProbeMetadata,
}: Pick<ReturnType<typeof zcodeMcpListParamsSchema.parse>, "workspace" | "mcpServers" | "includeProbeMetadata">): string {
  // 观察请求不能用旧配置的同名结果覆盖新配置；只保留摘要，不另存 DTO 中的凭据。
  return createHash("sha256")
    .update(JSON.stringify([
      workspace.workspaceKey,
      workspace.workspacePath,
      workspace.workspaceIdentity?.trim(),
      workspace.remoteSessionId,
      includeProbeMetadata,
      mcpServers,
    ]))
    .digest("hex");
}

/** 显式请求在配置准备前登记；只读观察不会接管 admission。 */
export function registerSettingsProbeAdmission(raw: McpPort | undefined): symbol {
  const admission = Symbol();
  if (raw) settingsProbeAdmissions.set(raw, admission);
  return admission;
}

/** OAuth 返回链接后，握手/配置准入仍可能在 request lease 之外运行。 */
export function hasSettingsProbeIdleBlockingWork(raw: McpPort | undefined): boolean {
  return raw !== undefined && settingsPorts.get(raw)?.pending === true;
}

export async function observeSettingsProbe(
  raw: McpPort | undefined,
  targetKey: string,
  includeProbeMetadata: boolean | undefined,
  project: ProjectResult,
): Promise<ZCodeMcpListResult> {
  // 观察只读相同身份、cwd 与配置的既有探测，不重新发现插件或准备目录。
  if (!raw) return project({});
  const completed = settingsProbeSnapshots.get(raw);
  if (completed?.targetKey === targetKey) return completed.result;
  const current = settingsPorts.get(raw);
  if (!current || current.targetKey !== targetKey) return project({});
  const revision = current.revision;
  const statuses = await current.port.status();
  if (!ownsSettingsProbe(raw, current, revision)) return project({});
  const released = includeProbeMetadata
    ? await releaseSettingsProbe(raw, current, revision, statuses, project)
    : undefined;
  if (released) return released;
  if (!ownsSettingsProbe(raw, current, revision)) return project({});
  return project(statuses, { released: false });
}

export async function connectSettingsProbe(input: SettingsProbeConnection): Promise<ZCodeMcpListResult> {
  const { raw, includeProbeMetadata, readStatuses, withReviews, project } = input;
  const probe = await beginSettingsProbe(input);
  if (!probe) return project({});
  const { lease, revision, connection } = probe;
  // OAuth 可以先返回授权链接；实际握手和释放仍由本次探测负责，不依赖页面轮询。
  const completed = connection.then(async () => {
    if (!ownsSettingsProbe(raw, lease, revision)) return project({});
    const statuses = await withReviews(await readStatuses(lease.port));
    if (!ownsSettingsProbe(raw, lease, revision)) return project({});
    lease.pending = false;
    lease.completedAt = new Date().toISOString();
    const released = includeProbeMetadata
      ? await releaseSettingsProbe(raw, lease, revision, statuses, project)
      : undefined;
    return released ??
      (ownsSettingsProbe(raw, lease, revision)
        ? project(statuses, { completedAt: lease.completedAt, released: false })
        : project({}));
  }).catch(async (error: unknown) => {
    if (ownsSettingsProbe(raw, lease, revision)) {
      lease.pending = false;
      if (includeProbeMetadata) {
        await releaseSettingsProbe(raw, lease, revision, {}, project).catch(() => undefined);
      }
    }
    throw error;
  });
  void completed.catch(() => undefined);
  const pending = await waitForOAuthAuthorizationSnapshot(lease.port, completed);
  if (pending && ownsSettingsProbe(raw, lease, revision) && lease.pending) {
    const statuses = await withReviews(pending);
    if (ownsSettingsProbe(raw, lease, revision) && lease.pending) {
      return project(statuses, { released: false });
    }
  }
  return completed;
}

async function waitForOAuthAuthorizationSnapshot(
  mcpPort: McpPort,
  connection: Promise<ZCodeMcpListResult>,
): Promise<Statuses | undefined> {
  const settled = connection.then(
    () => ({ kind: "completed" as const }),
    (error: unknown) => ({ kind: "failed" as const, error }),
  );
  const startedAt = Date.now();
  while (Date.now() - startedAt < MCP_OAUTH_AUTHORIZATION_STATUS_WAIT_MS) {
    const race = await Promise.race([
      settled,
      delay(MCP_OAUTH_AUTHORIZATION_STATUS_POLL_MS).then(() => ({ kind: "poll" as const })),
    ]);
    if (race.kind === "completed") return undefined;
    if (race.kind === "failed") throw race.error;
    const statuses = await mcpPort.status();
    if (Object.values(statuses).some((status) => Boolean(status.authorization?.authorizationUrl)))
      return statuses;
  }
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function enqueueSettingsPortTask<T>(raw: McpPort, task: () => Promise<T>): Promise<T> {
  const previous = settingsPortTails.get(raw) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  settingsPortTails.set(raw, tail);
  void tail.then(() => {
    if (settingsPortTails.get(raw) === tail) settingsPortTails.delete(raw);
  });
  return run;
}

function ownsSettingsProbe(raw: McpPort, lease: SettingsProbeLease, revision: number): boolean {
  return settingsPorts.get(raw) === lease &&
    lease.revision === revision && !lease.controller.signal.aborted;
}

/** 只释放本探测登记的引用。失败的引用保留以便重试；不能误报已释放。 */
async function disconnectProbeServers(raw: McpPort, lease: SettingsProbeLease): Promise<boolean> {
  for (const name of lease.heldServers) {
    try {
      await raw.disconnectServer(name);
      lease.heldServers.delete(name);
    } catch {
      // 其它连接仍可以释放，失败项由下次探测或 CLI 退出收口。
    }
  }
  return lease.heldServers.size === 0;
}

async function beginSettingsProbe({
  raw,
  targetKey,
  admission,
  guard,
  servers,
  options,
}: SettingsProbeConnection): Promise<{
  lease: SettingsProbeLease;
  revision: number;
  connection: Promise<McpConnectionSnapshot>;
} | undefined> {
  return enqueueSettingsPortTask(raw, async () => {
    if (settingsProbeAdmissions.get(raw) !== admission) return undefined;
    settingsProbeSnapshots.delete(raw);
    let lease = settingsPorts.get(raw);
    if (lease && (lease.targetKey !== targetKey || lease.controller.signal.aborted)) {
      // 旧握手不可在切换后迟到写入共享 port；确认旧引用清理后才能接管。
      lease.controller.abort();
      if (!(await disconnectProbeServers(raw, lease))) {
        throw new Error("Previous MCP settings probe could not be released");
      }
      lease = undefined;
    }
    if (!lease) {
      const controller = new AbortController();
      lease = {
        targetKey,
        port: guard(raw, controller.signal),
        controller,
        heldServers: new Set(),
        revision: 0,
        pending: false,
      };
      settingsPorts.set(raw, lease);
    }
    const revision = ++lease.revision;
    lease.pending = true;
    lease.completedAt = undefined;
    for (const name of Object.keys(servers)) lease.heldServers.add(name);
    // 在交出队列前提交配置收敛，旧请求即使是同一个工作区也不得释放新的探测引用。
    const port = lease.port;
    const connection = Promise.resolve().then(() => port.connectConfiguredServers(servers, options));
    void connection.catch(() => undefined);
    return { lease, revision, connection };
  });
}

/** 连接中、待授权或同步阻塞事实未知都不能释放。只读自己的租约，不枚举共享连接。 */
function canReleaseProbe(port: McpPort, statuses: Statuses): boolean {
  if (Object.values(statuses).some(
    (status) => Boolean(status.authorization?.authorizationUrl) || status.status === "connecting",
  )) return false;
  if (!port.hasIdleBlockingWork) return false;
  try {
    return !port.hasIdleBlockingWork();
  } catch {
    return false;
  }
}

/** 只释放指定 revision 的连接引用，不 close pool lease；和更换目标串行。 */
async function releaseSettingsProbe(
  raw: McpPort,
  lease: SettingsProbeLease,
  revision: number,
  statuses: Statuses,
  project: ProjectResult,
): Promise<ZCodeMcpListResult | undefined> {
  return enqueueSettingsPortTask(raw, async () => {
    if (!ownsSettingsProbe(raw, lease, revision) || lease.pending || !canReleaseProbe(raw, statuses)) {
      return undefined;
    }
    if (!(await disconnectProbeServers(raw, lease))) return undefined;
    settingsPorts.delete(raw);
    lease.controller.abort();
    const result = project(statuses, {
      ...(lease.completedAt ? { completedAt: lease.completedAt } : {}),
      released: true,
      releasedAt: new Date().toISOString(),
    });
    settingsProbeSnapshots.set(raw, { targetKey: lease.targetKey, result });
    return result;
  });
}

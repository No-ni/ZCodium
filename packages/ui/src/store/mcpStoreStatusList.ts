import type {
  McpServerStatus,
  ZCodeMcpServer,
  ZCodeMcpServerStatusSnapshot,
  ZCodeMcpStatusProbeMetadata,
} from "@zcode/shared";

type MappedMcpServerStatus = {
  authorization?: ZCodeMcpServerStatusSnapshot["authorization"];
  error?: string;
  failureKind?: ZCodeMcpServerStatusSnapshot["failureKind"];
  serverRequestId?: string;
  status: McpServerStatus;
};

function mapRuntimeStatusToUi(snapshot: ZCodeMcpServerStatusSnapshot): MappedMcpServerStatus {
  switch (snapshot.status) {
    case "connected":
    case "connecting":
      return {
        authorization: snapshot.authorization,
        status: snapshot.status,
      };
    case "disconnected":
      return {
        authorization: snapshot.authorization,
        status: snapshot.status,
        error: snapshot.error,
        failureKind: snapshot.failureKind,
        serverRequestId: snapshot.serverRequestId,
      };
    case "failed":
      return {
        status: "error",
        error: snapshot.error,
        failureKind: snapshot.failureKind ?? "connection_failed",
        serverRequestId: snapshot.serverRequestId,
      };
    case "disabled":
      return { status: "disabled", error: snapshot.error };
    case "untrusted":
      // 未授权是明确状态，不能降为状态未知或提示用户重启 Agent。
      return { status: "untrusted" };
  }
}

/**
 * 只更新检测来源元数据，不用自动 status 的空响应覆盖上次显式检测。
 * connect 结果重建来源；status 只可能在授权/交互收口后补 releasedAt。
 */
function mergeProbeMetadata(
  current: ZCodeMcpStatusProbeMetadata | undefined,
  probe: ZCodeMcpStatusProbeMetadata | undefined,
): ZCodeMcpStatusProbeMetadata | undefined {
  if (!probe) return current;
  if (probe.mode === "connect" && probe.executed) return probe;
  if (probe.mode === "status" && probe.released === true) {
    return {
      ...(current ?? probe),
      released: true,
      completedAt: probe.completedAt ?? current?.completedAt,
      releasedAt: probe.releasedAt,
    };
  }
  return current;
}

export function mergeMcpServerStatusSnapshots(
  servers: ZCodeMcpServer[],
  statuses: Record<string, ZCodeMcpServerStatusSnapshot>,
  options: {
    markMissingConnectingAsError?: boolean;
    probe?: ZCodeMcpStatusProbeMetadata;
  } = {},
): ZCodeMcpServer[] {
  const markMissingConnectingAsError = options.markMissingConnectingAsError ?? true;
  return servers.map((server) => {
    if (server.source !== "zcodeagentmcp") {
      return server;
    }
    const snapshot = statuses[server.name];
    const review = server.scope === "workspace" ? snapshot?.workspaceTrust : undefined;
    if (
      options.probe?.mode === "status" &&
      server.workspaceTrust &&
      ((review &&
        (review.declarationDigest !== server.workspaceTrust.declarationDigest ||
          review.trusted !== server.workspaceTrust.trusted)) ||
        (!review && !server.workspaceTrust.trusted))
    ) {
      // 只读快照不能覆盖之后已确认的信任决定，或复活旧授权链接。
      return server;
    }
    if (!snapshot) {
      if (markMissingConnectingAsError && server.enabled && server.status === "connecting") {
        return {
          ...server,
          // mcp/list 正常返回但缺少当前行时，继续保留 connecting 会让设置页无限转圈。
          status: "error",
          failureKind: "status_unavailable",
          toolCount: undefined,
        };
      }
      return server;
    }
    const mapped = mapRuntimeStatusToUi(snapshot);
    return {
      ...server,
      status: mapped.status,
      authorization: mapped.authorization,
      error: mapped.error,
      failureKind: mapped.failureKind,
      serverRequestId: mapped.serverRequestId,
      toolCount: snapshot.toolCount,
      workspaceTrust: server.scope === "workspace" ? (review ?? server.workspaceTrust) : undefined,
      statusProbe: mergeProbeMetadata(server.statusProbe, options.probe),
      changed: false,
      lastConnected:
        mapped.status === "connected" ? new Date(snapshot.updatedAt) : server.lastConnected,
    };
  });
}

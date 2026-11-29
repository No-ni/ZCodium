import { createHash } from "node:crypto";
import { appendFile, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import type {
  ModelRequestRecord,
  ModelRequestRecordCursor,
  ModelRequestRecordPage,
} from "./contract.js";

const PAGE_SIZE = 100;
const MAX_LABEL_LENGTH = 160;
const MODEL_REQUEST_RECORD_DIRS = ["debug", "rollout"] as const;
const RECORD_ID = /^[0-9a-f-]{36}$/u;
const UNSAFE_LABEL = /[\p{Cc}\p{Cf}]|:\/\/|^[\\/]|^[a-z]:[\\/]/iu;

export function safeModelRequestRecordLabel(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_LABEL_LENGTH) return "—";
  // 先规范化再检查路径前缀，否则空白会绕过前缀检查，并在落盘前被 trim 掉。
  const label = value.trim();
  return label && !UNSAFE_LABEL.test(label) ? label : "—";
}

export function projectLegacyModelRequestProviderNames(
  page: ModelRequestRecordPage,
  names: ReadonlyMap<string, string | null | undefined>,
): ModelRequestRecordPage {
  return {
    ...page,
    records: page.records.map((row) => {
      if (row.providerName !== undefined || row.provider === "—") return row;
      const name = safeModelRequestRecordLabel(names.get(row.provider));
      return name === "—" ? row : { ...row, providerName: name };
    }),
  };
}

function fileName(sessionId: string): string {
  return `model-requests-v1-${createHash("sha256").update(sessionId).digest("hex")}.jsonl`;
}

export async function appendModelRequestRecords(
  directory: string,
  sessionId: string,
  rows: readonly ModelRequestRecord[],
): Promise<void> {
  if (!rows.length) return;
  await mkdir(directory, { recursive: true });
  await appendFile(
    join(directory, fileName(sessionId)),
    // 不读文件尾部做检查：并发追加或进程退出可能留下残行。每批自带边界，避免吞掉下一条。
    `\n${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
    {
      encoding: "utf8",
      mode: 0o600,
    },
  );
}

export async function readModelRequestRecords(
  cliRoot: string,
  sessionId: string,
  before?: ModelRequestRecordCursor,
): Promise<ModelRequestRecordPage> {
  const candidates: ModelRequestRecord[] = [];
  let requests = 0;
  let retries = 0;
  let sentBytes: number | undefined;
  let savedBytes: number | undefined;
  let incomplete = false;

  for (const dir of MODEL_REQUEST_RECORD_DIRS) {
    const handle = await open(join(cliRoot, dir, fileName(sessionId)), "r").catch(
      (error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (!handle) continue;
    try {
      for await (const line of handle.readLines()) {
        if (line.length === 0) continue;
        const record = parseRecord(line);
        if (!record) {
          // 进程退出中断写入或并发读到残行，保留其他有效记录，不把残行算作完整统计。
          incomplete = true;
          continue;
        }
        requests++;
        if (record.retry) retries++;
        if (record.sentBytes !== undefined) {
          sentBytes = (sentBytes ?? 0) + record.sentBytes;
          if (record.originalBytes !== undefined) {
            savedBytes = (savedBytes ?? 0) + record.originalBytes - record.sentBytes;
          }
        }
        if (!before || newestFirst(record, before) > 0) candidates.push(record);
        if (candidates.length >= PAGE_SIZE * 2 + 1) {
          candidates.sort(newestFirst).length = PAGE_SIZE + 1;
        }
      }
    } finally {
      await handle.close();
    }
  }
  const records = candidates.sort(newestFirst).slice(0, PAGE_SIZE);
  const last = records.at(-1);
  return {
    records,
    ...(last && candidates.length > PAGE_SIZE
      ? { next: { id: last.id, startedAt: last.startedAt } }
      : {}),
    summary: { requests, retries, sentBytes, savedBytes, ...(incomplete ? { incomplete } : {}) },
  };
}

function newestFirst(left: ModelRequestRecordCursor, right: ModelRequestRecordCursor): number {
  return right.startedAt - left.startedAt || right.id.localeCompare(left.id);
}

function measured(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseRecord(line: string): ModelRequestRecord | undefined {
  let row: Partial<Record<keyof ModelRequestRecord, unknown>>;
  try {
    row = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!row || typeof row !== "object" || typeof row.id !== "string" || !RECORD_ID.test(row.id))
    return undefined;
  const { encoding, outcome } = row;
  const startedAt = measured(row.startedAt);
  const totalMs = measured(row.totalMs);
  if (startedAt === undefined || startedAt > 8.64e15 || totalMs === undefined) return undefined;
  if (encoding !== "off" && encoding !== "brotli" && encoding !== "gzip" && encoding !== "zstd" && encoding !== "unknown")
    return undefined;
  if (
    outcome !== "ok" &&
    outcome !== "http-error" &&
    outcome !== "failed" &&
    outcome !== "cancelled"
  )
    return undefined;
  const providerName = safeModelRequestRecordLabel(row.providerName);
  const cacheHitRate = measured(row.cacheHitRate);
  return {
    id: row.id,
    startedAt,
    totalMs,
    encoding,
    outcome,
    model: safeModelRequestRecordLabel(row.model),
    provider: safeModelRequestRecordLabel(row.provider),
    ...(row.providerName !== undefined && {
      providerName: providerName === "—" ? null : providerName,
    }),
    ...(row.purpose === "title-generation" || row.purpose === "memory-summary"
      ? { purpose: row.purpose }
      : {}),
    retry: row.retry === true,
    httpStatus: measured(row.httpStatus),
    originalBytes: measured(row.originalBytes),
    sentBytes: measured(row.sentBytes),
    imageCount: measured(row.imageCount),
    imageBytes: measured(row.imageBytes),
    responseBytes: measured(row.responseBytes),
    sendMs: measured(row.sendMs),
    firstTextMs: measured(row.firstTextMs),
    tokensPerSecond: measured(row.tokensPerSecond),
    cacheHitRate: cacheHitRate !== undefined && cacheHitRate <= 1 ? cacheHitRate : undefined,
  };
}

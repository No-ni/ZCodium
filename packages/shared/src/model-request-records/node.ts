import { createHash } from "node:crypto";
import { appendFile, mkdir, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  compareModelRequestRecords,
  normalizeModelRequestRecordLimit,
  type ModelRequestActiveRecord,
  type ModelRequestRecord,
  type ModelRequestRecordCursor,
  type ModelRequestRecordPage,
  type ModelRequestRecordWindow,
} from "./contract.js";

const RECENT_SIZE = 101;
const HISTORY_CACHE_SIZE = 16;
const MAX_LINE_BYTES = 16 * 1024;
const TAIL_SIGNATURE_BYTES = 64;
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

type Summary = { requests: number; retries: number; sentBytes?: number; savedBytes?: number };
type Window = { rows: ModelRequestRecord[]; summary: Summary };
type FileSnapshot = {
  identity: string;
  version: string;
  size: number;
  tail: Buffer;
  partial: Buffer;
  discardLine: boolean;
  incomplete: boolean;
  all: Window;
  main: Window;
};

function newWindow(previous?: Window): Window {
  return {
    rows: previous?.rows.slice() ?? [],
    summary: previous ? { ...previous.summary } : { requests: 0, retries: 0 },
  };
}

function recordInto(window: Window, row: ModelRequestRecord, before?: ModelRequestRecordCursor) {
  const { summary } = window;
  summary.requests++;
  if (row.retry) summary.retries++;
  if (row.sentBytes !== undefined) {
    summary.sentBytes = (summary.sentBytes ?? 0) + row.sentBytes;
    if (row.originalBytes !== undefined)
      summary.savedBytes = (summary.savedBytes ?? 0) + row.originalBytes - row.sentBytes;
  }
  if (!before || compareModelRequestRecords(row, before) > 0) window.rows.push(row);
  if (window.rows.length >= RECENT_SIZE * 2)
    window.rows.sort(compareModelRequestRecords).length = RECENT_SIZE;
}

async function readBytes(handle: FileHandle, position: number, size: number): Promise<Buffer> {
  const buffer = Buffer.alloc(size);
  const { bytesRead } = await handle.read(buffer, 0, size, position);
  return buffer.subarray(0, bytesRead);
}

function acceptChunk(snapshot: FileSnapshot, chunk: Buffer, before?: ModelRequestRecordCursor) {
  // 按字节保留未完成行；UTF-8 字符可能正好跨缓冲区或落盘批次，不能单独解码两半。
  let start = 0;
  for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
    const length = snapshot.partial.length + end - start;
    if (snapshot.discardLine || length > MAX_LINE_BYTES) {
      snapshot.incomplete = true;
    } else if (length > 0) {
      const part = chunk.subarray(start, end);
      const line = snapshot.partial.length ? Buffer.concat([snapshot.partial, part]) : part;
      const text = line.toString("utf8").replace(/\r$/u, "");
      if (text) {
        const row = parseRecord(text);
        if (row) {
          recordInto(snapshot.all, row, before);
          if (!row.purpose) recordInto(snapshot.main, row, before);
        } else snapshot.incomplete = true;
      }
    }
    snapshot.partial = Buffer.alloc(0);
    snapshot.discardLine = false;
    start = end + 1;
  }
  const remainder = chunk.subarray(start);
  if (snapshot.partial.length + remainder.length > MAX_LINE_BYTES) {
    snapshot.partial = Buffer.alloc(0);
    snapshot.discardLine = true;
  } else if (!snapshot.discardLine && remainder.length > 0) {
    snapshot.partial = Buffer.concat([snapshot.partial, remainder]);
  }
}

async function loadFile(
  path: string,
  previous?: FileSnapshot,
  before?: ModelRequestRecordCursor,
): Promise<FileSnapshot | undefined> {
  const handle = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const stat = await handle.stat();
    const identity = [stat.dev, stat.ino, stat.birthtimeMs].join(":");
    const version = [identity, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
    if (previous?.version === version) return previous;
    const canAppend =
      previous?.identity === identity &&
      previous.size < stat.size &&
      previous.tail.equals(
        await readBytes(handle, previous.size - previous.tail.length, previous.tail.length),
      );
    const base = canAppend ? previous : undefined;
    const snapshot: FileSnapshot = {
      identity,
      version,
      size: stat.size,
      tail: Buffer.alloc(0),
      partial: base?.partial ?? Buffer.alloc(0),
      discardLine: base?.discardLine ?? false,
      incomplete: base?.incomplete ?? false,
      all: newWindow(base?.all),
      main: newWindow(base?.main),
    };
    for (let offset = base?.size ?? 0; offset < stat.size; ) {
      const chunk = await readBytes(handle, offset, Math.min(64 * 1024, stat.size - offset));
      // 并发截断：不缓存半次读取；下一次观察从新的文件版本重建。
      if (!chunk.length) throw new Error("Request record file changed during read");
      acceptChunk(snapshot, chunk, before);
      offset += chunk.length;
    }
    const tailLength = Math.min(TAIL_SIGNATURE_BYTES, stat.size);
    snapshot.tail = await readBytes(handle, stat.size - tailLength, tailLength);
    if (snapshot.tail.length !== tailLength)
      throw new Error("Request record file changed during read");
    for (const window of [snapshot.all, snapshot.main])
      window.rows.sort(compareModelRequestRecords).splice(RECENT_SIZE);
    return snapshot;
  } finally {
    await handle.close();
  }
}

function optionalSum(left?: number, right?: number): number | undefined {
  return left === undefined && right === undefined ? undefined : (left ?? 0) + (right ?? 0);
}

function toPage(
  files: readonly (FileSnapshot | undefined)[],
  options: ModelRequestRecordWindow,
): ModelRequestRecordPage {
  const limit = normalizeModelRequestRecordLimit(options.limit);
  const rows: ModelRequestRecord[] = [];
  const summary: Summary & { incomplete?: true } = { requests: 0, retries: 0 };
  for (const file of files) {
    if (!file) continue;
    const { rows: candidates, summary: counts } =
      options.includeAuxiliary === false ? file.main : file.all;
    rows.push(...candidates);
    summary.requests += counts.requests;
    summary.retries += counts.retries;
    summary.sentBytes = optionalSum(summary.sentBytes, counts.sentBytes);
    summary.savedBytes = optionalSum(summary.savedBytes, counts.savedBytes);
    if (file.incomplete || file.discardLine || file.partial.length) summary.incomplete = true;
  }
  const records = rows.sort(compareModelRequestRecords).slice(0, limit);
  const last = records.at(-1);
  return {
    records,
    summary,
    ...(last && rows.length > limit ? { next: { id: last.id, startedAt: last.startedAt } } : {}),
  };
}

export function createModelRequestHistoryReader() {
  type Files = readonly (FileSnapshot | undefined)[];
  const recent = new Map<string, Files>();
  const reading = new Map<string, Promise<Files>>();
  return {
    async read(
      cliRoot: string,
      sessionId: string,
      options: ModelRequestRecordWindow = {},
    ): Promise<ModelRequestRecordPage> {
      const paths = MODEL_REQUEST_RECORD_DIRS.map((dir) => join(cliRoot, dir, fileName(sessionId)));
      if (options.before) {
        const files = await Promise.all(
          paths.map((path) => loadFile(path, undefined, options.before)),
        );
        return toPage(files, options);
      }
      const key = paths[0]!;
      let pending = reading.get(key);
      if (!pending) {
        const previous = recent.get(key);
        pending = Promise.all(paths.map((path, index) => loadFile(path, previous?.[index])))
          .then((files) => {
            recent.delete(key);
            recent.set(key, files);
            if (recent.size > HISTORY_CACHE_SIZE) recent.delete(recent.keys().next().value!);
            return files;
          })
          .finally(() => {
            reading.delete(key);
          });
        reading.set(key, pending);
      }
      const files = await pending;
      return {
        ...toPage(files, options),
        revision: createHash("sha256")
          .update(
            JSON.stringify([
              files.map((file) => file?.version),
              options.includeAuxiliary !== false,
              normalizeModelRequestRecordLimit(options.limit),
            ]),
          )
          .digest("hex"),
      };
    },
  };
}

export async function readModelRequestRecords(
  cliRoot: string,
  sessionId: string,
  before?: ModelRequestRecordCursor,
): Promise<ModelRequestRecordPage> {
  const { revision: _revision, ...page } = await createModelRequestHistoryReader().read(
    cliRoot,
    sessionId,
    { before },
  );
  return page;
}

/** 在途和终态共享同一个按出站时间排序的窗口；翻历史只读终态。 */
export function mergeActiveModelRequestRecords(
  page: ModelRequestRecordPage,
  activeRecords: readonly ModelRequestActiveRecord[],
  options: ModelRequestRecordWindow,
): ModelRequestRecordPage {
  const committed = new Set(page.records.map(({ id }) => id));
  const active = activeRecords.filter(
    (row) => !committed.has(row.id) && (options.includeAuxiliary !== false || !row.purpose),
  );
  const rows = [...page.records, ...active].sort(compareModelRequestRecords);
  const chosen = rows.slice(0, normalizeModelRequestRecordLimit(options.limit));
  const records = chosen.filter((row) => row.outcome !== "pending");
  const last = chosen.at(-1);
  return {
    ...page,
    records,
    active: chosen.filter((row) => row.outcome === "pending"),
    activeCount: active.length,
    next:
      last && (page.next || records.length < page.records.length)
        ? { id: last.id, startedAt: last.startedAt }
        : undefined,
  };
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
  if (
    encoding !== "off" &&
    encoding !== "brotli" &&
    encoding !== "gzip" &&
    encoding !== "zstd" &&
    encoding !== "unknown"
  )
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

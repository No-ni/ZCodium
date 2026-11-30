import { z } from "zod";

export type ModelRequestEncoding = "off" | "brotli" | "gzip" | "zstd" | "unknown";
export type ModelRequestPurpose = "title-generation" | "memory-summary";
export type ModelRequestOutcome = "ok" | "http-error" | "failed" | "cancelled";

export interface ModelRequestRecordCursor {
  readonly id: string;
  readonly startedAt: number;
}

interface ModelRequestRecordFields extends ModelRequestRecordCursor {
  readonly model: string;
  readonly provider: string;
  /** Undefined on legacy rows; null when the current binding has no usable display name. */
  readonly providerName?: string | null;
  readonly purpose?: ModelRequestPurpose;
  readonly encoding: ModelRequestEncoding;
  readonly retry: boolean;
  readonly httpStatus?: number;
  readonly originalBytes?: number;
  readonly sentBytes?: number;
  readonly imageCount?: number;
  readonly imageBytes?: number;
  readonly responseBytes?: number;
  /** 客户端提交完整请求体的耗时，不代表上游接收完成。 */
  readonly sendMs?: number;
  /** 兼容旧字段名；新行记录第一个有效输出（正文、推理或工具参数）。 */
  readonly firstTextMs?: number;
  readonly tokensPerSecond?: number;
  /** 缓存读取占总输入的比例（0–1）；未报告时缺省。 */
  readonly cacheHitRate?: number;
}

export interface ModelRequestRecord extends ModelRequestRecordFields {
  readonly outcome: ModelRequestOutcome;
  readonly totalMs: number;
}

// 进程内观测只返回净化后的元数据；这里的协议 DTO 不读请求正文或原始错误。
const measured = z.number().finite().nonnegative();
const activeRequestRecordSchema = z.object({
  id: z.string().regex(/^[0-9a-f-]{36}$/u),
  startedAt: measured.max(8.64e15),
  model: z.string().max(160),
  provider: z.string().max(160),
  providerName: z.string().max(160).nullable().optional(),
  purpose: z.enum(["title-generation", "memory-summary"]).optional(),
  encoding: z.enum(["off", "brotli", "gzip", "zstd", "unknown"]),
  retry: z.boolean(),
  outcome: z.literal("pending"),
  originalBytes: measured.optional(),
  sentBytes: measured.optional(),
  imageCount: measured.optional(),
  imageBytes: measured.optional(),
});
export const activeModelRequestRecordsSchema = z.array(activeRequestRecordSchema);
export type ModelRequestActiveRecord = ModelRequestRecordFields &
  z.infer<typeof activeRequestRecordSchema> & { readonly totalMs?: undefined };
export type ModelRequestRecordEntry = ModelRequestRecord | ModelRequestActiveRecord;

export interface ModelRequestRecordWindow {
  readonly includeAuxiliary?: boolean;
  readonly limit?: number;
  readonly before?: ModelRequestRecordCursor;
}

export interface ModelRequestRecordQuery extends ModelRequestRecordWindow {
  readonly taskId: string;
  readonly workspacePath?: string;
  readonly workspaceIdentity?: string;
  readonly ifNoneMatch?: string;
}

export function compareModelRequestRecords(
  left: ModelRequestRecordCursor,
  right: ModelRequestRecordCursor,
): number {
  return right.startedAt - left.startedAt || right.id.localeCompare(left.id);
}

export function normalizeModelRequestRecordLimit(limit?: number): number {
  return limit === 30 || limit === 50 ? limit : 100;
}

export interface ModelRequestRecordPage {
  readonly records: readonly ModelRequestRecord[];
  readonly next?: ModelRequestRecordCursor;
  readonly active?: readonly ModelRequestActiveRecord[];
  readonly activeCount?: number;
  /** 缺省代表旧 Host；新 Host 可对同范围的未变化快照省去列表。 */
  readonly revision?: string;
  readonly unchanged?: true;
  readonly summary: {
    readonly requests: number;
    readonly retries: number;
    readonly sentBytes?: number;
    readonly savedBytes?: number;
    readonly incomplete?: boolean;
  };
}

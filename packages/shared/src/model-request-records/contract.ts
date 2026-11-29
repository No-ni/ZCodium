export type ModelRequestEncoding = "off" | "brotli" | "gzip" | "zstd" | "unknown";
export type ModelRequestPurpose = "title-generation" | "memory-summary";
export type ModelRequestOutcome = "ok" | "http-error" | "failed" | "cancelled";

export interface ModelRequestRecordCursor {
  readonly id: string;
  readonly startedAt: number;
}

export interface ModelRequestRecord extends ModelRequestRecordCursor {
  readonly model: string;
  readonly provider: string;
  /** Undefined on legacy rows; null when the current binding has no usable display name. */
  readonly providerName?: string | null;
  readonly purpose?: ModelRequestPurpose;
  readonly encoding: ModelRequestEncoding;
  readonly retry: boolean;
  readonly outcome: ModelRequestOutcome;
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
  readonly totalMs: number;
  readonly tokensPerSecond?: number;
  /** 缓存读取占总输入的比例（0–1）；未报告时缺省。 */
  readonly cacheHitRate?: number;
}

export interface ModelRequestRecordPage {
  readonly records: readonly ModelRequestRecord[];
  readonly next?: ModelRequestRecordCursor;
  readonly summary: {
    readonly requests: number;
    readonly retries: number;
    readonly sentBytes?: number;
    readonly savedBytes?: number;
    readonly incomplete?: boolean;
  };
}

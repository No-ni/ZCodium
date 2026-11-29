import type { Logger } from "@zcode/contracts";

/** 渠道级压缩算法；off 表示不压缩；仅在请求记录打开时读取已知字符串长度，不读流。 */
export type RequestCompressionAlgorithm = "off" | "brotli" | "gzip" | "zstd";

/**
 * 单个渠道在本次进程内的压缩事实。
 *
 * 由执行器按 providerId / Base URL / 协议持有；只有降级重发成功才更新，不落盘。
 */
export interface RequestCompressionState {
  brotliUnsupported: boolean;
  zstdUnsupported?: boolean;
}

export interface RequestCompressionAttempt {
  readonly encoding: RequestCompressionAlgorithm | "unknown";
  readonly originalBody?: string;
  readonly sentBytes?: number;
}

export interface RequestCompressionFetchOptions {
  /** 内层 transport：代理/证书已装配；调用前外层已完成明文 option map 与协议兼容。 */
  readonly fetch: typeof globalThis.fetch;
  readonly observeAttempt?: (attempt: RequestCompressionAttempt) => typeof globalThis.fetch;
  /** 只用于日志与记忆分桶，不参与请求构造。 */
  readonly providerId: string;
  readonly algorithm: RequestCompressionAlgorithm;
  readonly state?: RequestCompressionState;
  readonly logger?: Logger;
}

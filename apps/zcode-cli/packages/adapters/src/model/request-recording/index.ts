import { randomUUID } from "node:crypto";
import type { ModelRequestActiveRecord, ModelRequestPurpose, ModelRequestRecord } from "@zcode/shared/model-request-records";
import {
  appendModelRequestRecords,
  safeModelRequestRecordLabel,
} from "@zcode/shared/model-request-records/node";
import {
  readProviderErrorHttpStatus,
  type RequestCompressionAttempt,
} from "../request-compression/index.js";
import { measureRequestImages } from "./images.js";

type ProviderFetch = typeof globalThis.fetch;
type ObserveBodySend = (onBodySent: () => void, send: () => Promise<Response>) => Promise<Response>;
type RecordSink = (records: readonly ModelRequestRecord[]) => Promise<void>;
type RequestRow = Omit<ModelRequestRecord, "outcome" | "totalMs">;
type AttemptResult = {
  ok: boolean;
  cancelled?: boolean;
  usage?: { inputTokens?: number; cacheReadTokens?: number; outputTokens?: number };
};

interface Attempt {
  row: RequestRow;
  start: number;
  end?: number;
  bodySent?: number;
  firstOutput?: number;
  outputEnd?: number;
  status?: number;
  responseBytes?: number;
  transportFailed?: boolean;
}

// Runtime 查询只读当前 CLI 进程；进程退出时不会遗留无法收口的在途记录。
const activeRecords = new Map<string, Map<string, ModelRequestActiveRecord>>();

export function readActiveModelRequestRecords(sessionId: string): readonly ModelRequestActiveRecord[] {
  return [...(activeRecords.get(sessionId)?.values() ?? [])];
}

export interface ModelRequestRecordTarget {
  begin?(row: ModelRequestActiveRecord): void;
  readonly purpose?: ModelRequestPurpose;
  nextIsRetry(): boolean;
  write: RecordSink;
}

export function createModelRequestRecordTarget(
  directory: string | undefined,
  sessionId: unknown,
  operation?: string,
  initialRetry = false,
): ModelRequestRecordTarget | undefined {
  if (!directory || typeof sessionId !== "string" || !sessionId) return undefined;
  let dispatched = initialRetry;
  return {
    // 只接受统一调用作用域里的已知操作，不能用模型名或请求正文区分辅助用途。
    purpose:
      operation === "session_title_generation" || operation === "goal_title_generation"
        ? "title-generation"
        : operation === "project_memory_extract"
          ? "memory-summary"
          : undefined,
    nextIsRetry() {
      const retry = dispatched;
      dispatched = true;
      return retry;
    },
    begin(row) {
      let session = activeRecords.get(sessionId);
      if (!session) activeRecords.set(sessionId, (session = new Map()));
      session.set(row.id, row);
    },
    async write(rows) {
      try {
        await appendModelRequestRecords(directory, sessionId, rows);
      } finally {
        // 先让终态可读，再撤下在途；写失败也不能留下幽灵请求。
        const session = activeRecords.get(sessionId);
        if (session) {
          for (const row of rows) session.delete(row.id);
          if (!session.size) activeRecords.delete(sessionId);
        }
      }
    },
  };
}

/** 单个 SDK attempt，最多包含初次出站和压缩降级；不跨 session 或并发调用共享。 */
export class ModelRequestRecording {
  private current?: Attempt;
  private finished = false;
  private writeTail?: Promise<void>;

  constructor(
    private readonly target: ModelRequestRecordTarget,
    private readonly model: Pick<ModelRequestRecord, "provider" | "providerName" | "model">,
    private readonly now: () => number = () => performance.now(),
  ) {}

  wrap(
    fetch: ProviderFetch,
    metadata: RequestCompressionAttempt,
    observeBodySend?: ObserveBodySend,
  ): ProviderFetch {
    return async (input, init) => {
      const signal =
        init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
      // 路由 await 期间可能取消；仍按原 fetch 语义处理取消，但不新增未出站的行。
      if (this.finished || signal?.aborted) return fetch(input, init);
      const originalBody = metadata.originalBody;
      const originalBytes =
        originalBody === undefined ? undefined : Buffer.byteLength(originalBody);
      const images = originalBody === undefined ? undefined : measureRequestImages(originalBody);
      const providerName = safeModelRequestRecordLabel(this.model.providerName);
      const attempt: Attempt = {
        row: {
          id: randomUUID(),
          startedAt: Date.now(),
          provider: safeModelRequestRecordLabel(this.model.provider),
          providerName: providerName === "—" ? null : providerName,
          purpose: this.target.purpose,
          model: safeModelRequestRecordLabel(this.model.model),
          encoding: metadata.encoding,
          originalBytes,
          sentBytes: metadata.sentBytes,
          ...images,
          retry: this.target.nextIsRetry(),
        },
        start: this.now(),
      };
      // 在传输报错时定性。之后等待重试时即使取消，已失败的物理请求也不应被改成已取消。
      const failTransport = () => {
        attempt.transportFailed = !signal?.aborted;
        attempt.end ??= this.now();
      };
      // 同一 SDK attempt 的降级/重发已取代上一条物理请求；不让旧行等新响应结束才收口。
      const superseded = this.current;
      if (superseded) void this.persist(this.toTerminal(superseded, { ok: false }));
      this.current = attempt;
      this.target.begin?.({ ...attempt.row, outcome: "pending" });
      try {
        const send = () => fetch(input, init);
        const response = await (observeBodySend
          ? observeBodySend(() => {
              // 只记录由此次网络出站确认的完成；无事件不能用响应到达时间推算。
              if (!this.finished && !signal?.aborted && attempt.end === undefined) {
                attempt.bodySent ??= this.now();
              }
            }, send)
          : send());
        attempt.status = response.status || undefined;
        return this.observeBody(response, attempt, failTransport);
      } catch (error) {
        // transport 也会以结构化异常返回 415；降级已经识别时，记录不能把同一请求降成无状态码失败。
        failTransport();
        attempt.status ??= readProviderErrorHttpStatus(error);
        throw error;
      }
    };
  }

  markOutput(): void {
    const current = this.current;
    if (!current) return;
    current.firstOutput ??= this.now();
  }

  markOutputEnd(): void {
    const current = this.current;
    if (current) current.outputEnd ??= this.now();
  }

  async finish(result: AttemptResult): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    const attempt = this.current;
    this.current = undefined;
    if (attempt) await this.persist(this.toTerminal(attempt, result));
  }

  private persist(row: ModelRequestRecord): Promise<void> {
    // 记录是旁路；权限、磁盘、退出等问题不应影响模型返回，也不应泄露原始异常。
    const append = async () => {
      try {
        await this.target.write([row]);
      } catch {
        // 记录失败不能阻断后续真实出站的诊断收口。
      }
    };
    const pending = this.writeTail ? this.writeTail.then(append) : append();
    this.writeTail = pending;
    return pending;
  }

  private toTerminal(attempt: Attempt, result: AttemptResult): ModelRequestRecord {
    const outputMs =
      attempt.firstOutput !== undefined && attempt.outputEnd !== undefined
        ? attempt.outputEnd - attempt.firstOutput
        : undefined;
    const outcome =
      attempt.status !== undefined && attempt.status >= 400
        ? "http-error"
        : attempt.transportFailed
          ? "failed"
          : result.cancelled
            ? "cancelled"
            : result.ok
              ? "ok"
              : "failed";
    // SDK 只交付最终响应的 usage，不能把它分摊到压缩拒绝或其他重发行上。
    const usage = outcome === "ok" ? result.usage : undefined;
    const { inputTokens, cacheReadTokens, outputTokens } = usage ?? {};
    const cacheHitRate =
      inputTokens !== undefined &&
      Number.isFinite(inputTokens) &&
      inputTokens > 0 &&
      cacheReadTokens !== undefined &&
      Number.isFinite(cacheReadTokens) &&
      cacheReadTokens >= 0 &&
      cacheReadTokens <= inputTokens
        ? cacheReadTokens / inputTokens
        : undefined;
    // 底层可能先读完一批字节，SDK 稍后才交付正文/finish；总时长不能早于已观测到的输出。
    const end = Math.max(
      attempt.end ?? this.now(),
      attempt.bodySent ?? 0,
      attempt.firstOutput ?? 0,
      attempt.outputEnd ?? 0,
    );
    const tokensPerSecond =
      outputMs !== undefined &&
      outputMs > 0 &&
      outputTokens !== undefined &&
      Number.isFinite(outputTokens) &&
      outputTokens >= 0
        ? (outputTokens * 1_000) / outputMs
        : undefined;
    return {
      ...attempt.row,
      httpStatus: attempt.status,
      outcome,
      responseBytes: attempt.responseBytes,
      sendMs: attempt.bodySent === undefined ? undefined : attempt.bodySent - attempt.start,
      totalMs: Math.max(0, end - attempt.start),
      firstTextMs:
        attempt.firstOutput === undefined ? undefined : attempt.firstOutput - attempt.start,
      tokensPerSecond,
      cacheHitRate,
    };
  }

  private observeBody(response: Response, attempt: Attempt, failTransport: () => void): Response {
    const body = response.body;
    if (!body || response.status < 200) {
      attempt.end = this.now();
      if (!body) attempt.responseBytes = 0;
      return response;
    }
    const reader = body.getReader();
    const end = () => {
      attempt.end ??= this.now();
    };
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            failTransport();
            controller.error(error);
            return;
          }
          attempt.responseBytes ??= 0;
          if (chunk.done) {
            end();
            controller.close();
          } else {
            attempt.responseBytes += chunk.value.byteLength;
            controller.enqueue(chunk.value);
          }
        },
        cancel(reason) {
          end();
          return reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    const observed = new Response(stream, response);
    // 不能仅重建状态和 Header：现有调用方也可能用 response.url/type/redirected。
    for (const key of ["url", "type", "redirected"] as const) {
      Object.defineProperty(observed, key, { value: response[key] });
    }
    return observed;
  }
}

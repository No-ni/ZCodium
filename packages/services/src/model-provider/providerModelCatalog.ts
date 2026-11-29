import { isZCodiumOfficialServiceHostname, type ApiClient } from "@zcode/shared";
import type { ProviderApiType } from "@zcode/provider";

export interface ProviderModelCatalogMetadata {
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
}

export type ProviderModelCatalogResult =
  | {
      readonly success: true;
      readonly modelIds: readonly string[];
      readonly metadata?: Readonly<Record<string, ProviderModelCatalogMetadata>>;
      readonly source: "primary" | "fallback";
    }
  | {
      readonly success: false;
      readonly error: {
        readonly code:
          | "provider-unavailable"
          | "unsupported-access"
          | "base-url-missing"
          | "api-key-missing"
          | "request-failed"
          | "empty-catalog";
        readonly message: string;
      };
    };

interface CatalogRequest {
  readonly apiType: ProviderApiType;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly headers?: Readonly<Record<string, string>> | null;
}

export type ProviderModelCatalogLister = (
  request: CatalogRequest,
) => Promise<ProviderModelCatalogResult>;

const MAX_MODELS = 1_000;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const ANTHROPIC_VERSION = "2023-06-01";

function catalogUrls(request: CatalogRequest): string[] {
  const url = new URL(request.baseUrl.trim());
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    isZCodiumOfficialServiceHostname(url.hostname)
  ) {
    throw new Error("Unsupported provider catalog endpoint");
  }
  const base = url.href.replace(/\/+$/, "");
  // 已含 API 版本的基地址不叠加版本段；备用路径仍在用户已配置的同一基地址下。
  if (/\/v\d+(?:alpha|beta)?\d*$/i.test(base)) return [`${base}/models`];
  return request.apiType === "anthropic-messages"
    ? [`${base}/v1/models`, `${base}/models`]
    : [`${base}/models`, `${base}/v1/models`];
}

function catalogHeaders(request: CatalogRequest): Headers {
  const headers = new Headers({ accept: "application/json" });
  if (request.apiType === "anthropic-messages") {
    headers.set("anthropic-version", ANTHROPIC_VERSION);
    if (request.apiKey) headers.set("x-api-key", request.apiKey);
  } else if (request.apiKey) {
    headers.set("authorization", `Bearer ${request.apiKey}`);
  }
  // Headers.set 按大小写不敏感覆盖，避免两个鉴权值一起发送。
  for (const [name, value] of Object.entries(request.headers ?? {})) headers.set(name, value);
  return headers;
}

async function readCatalogJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("Catalog request failed");
  }
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    void response.body.cancel().catch(() => undefined);
    throw new Error("Catalog response too large");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return JSON.parse(text + decoder.decode()) as unknown;
      bytes += part.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("Catalog response too large");
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function collectCatalog(payload: unknown) {
  const envelope = payload as { data?: unknown; models?: unknown } | null;
  const entries: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray(envelope?.data)
      ? envelope.data
      : Array.isArray(envelope?.models)
        ? envelope.models
        : [];
  const modelIds = new Set<string>();
  const metadata = new Map<string, ProviderModelCatalogMetadata>();
  for (const entry of entries) {
    const row = entry as Record<string, unknown> | null;
    const id = typeof entry === "string" ? entry : row?.id;
    if (typeof id !== "string") continue;
    const modelId = id.trim();
    if (!modelId || modelId.length > MAX_MODEL_ID_LENGTH || modelIds.has(modelId)) continue;
    modelIds.add(modelId);
    const contextWindow = positiveInteger(
      row?.context_window ?? row?.contextWindow ?? row?.inputTokenLimit,
    );
    const maxOutputTokens = positiveInteger(
      row?.max_output_tokens ?? row?.maxOutputTokens ?? row?.outputTokenLimit,
    );
    if (contextWindow !== undefined || maxOutputTokens !== undefined) {
      metadata.set(modelId, { contextWindow, maxOutputTokens });
    }
    if (modelIds.size >= MAX_MODELS) break;
  }
  return { modelIds: [...modelIds], metadata: Object.fromEntries(metadata) };
}

export function createProviderModelCatalogLister(options: {
  apiClient: ApiClient;
}): ProviderModelCatalogLister {
  return async (request) => {
    let firstFailure: Extract<ProviderModelCatalogResult, { success: false }> | undefined;
    try {
      const headers = catalogHeaders(request);
      for (const [index, url] of catalogUrls(request).entries()) {
        try {
          const response = await options.apiClient.request(url, {
            method: "GET",
            headers,
            timeoutMs: TIMEOUT_MS,
            signal: AbortSignal.timeout(TIMEOUT_MS),
            redirect: "error",
            authFailurePolicy: "caller-handled",
          });
          const { modelIds, metadata } = collectCatalog(await readCatalogJson(response));
          if (modelIds.length) {
            return {
              success: true,
              modelIds,
              metadata,
              source: index === 0 ? "primary" : "fallback",
            };
          }
          firstFailure ??= {
            success: false,
            error: { code: "empty-catalog", message: "Empty catalog" },
          };
        } catch {
          firstFailure ??= {
            success: false,
            error: { code: "request-failed", message: "Catalog request failed" },
          };
        }
      }
    } catch {
      // 无效地址或自定义头以固定错误结束，不回显 URL、Key 或服务响应。
    }
    return (
      firstFailure ?? {
        success: false,
        error: { code: "request-failed", message: "Catalog request failed" },
      }
    );
  };
}

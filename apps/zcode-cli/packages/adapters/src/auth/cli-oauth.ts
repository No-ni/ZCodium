import { randomBytes } from "node:crypto";
import type { HttpClientPort, HttpClientRunOptions, TraceContext } from "@zcode/contracts";

export type CliOAuthProviderId = "zai" | "bigmodel";
const POLL_TOKEN_BYTES = 32;
/** 服务端 flow 无效、已过期或 poll_token 不匹配；过期后随 HTTP 400 返回。 */
export const CLI_OAUTH_INVALID_FLOW_CODE = 3004;

export interface CliOAuthClientOptions {
  baseUrl?: string;
  providerId: CliOAuthProviderId;
  httpClient: HttpClientPort;
  trace?: TraceContext;
}

export interface CliOAuthInitInput {
  pollToken: string;
}

export interface CliOAuthInitData {
  authorize_url: string;
  expires_at: number;
  flow_id: string;
  poll_interval_sec: number;
  /** 服务端当前时间（Unix 秒），与 expires_at 同属服务端时钟；旧服务端未返回时为 undefined。 */
  server_time?: number;
}

export interface CliOAuthPollInput {
  flowId: string;
  pollToken: string;
}

export interface CliOAuthUser {
  avatar?: string;
  email?: string;
  name?: string;
  user_id: string;
}

export interface CliOAuthReadyData {
  status: "ready";
  token: string;
  user: CliOAuthUser;
  providerId: CliOAuthProviderId;
  accessToken: string;
  refreshToken?: string;
}

export interface CliOAuthPendingData {
  status: "pending";
}

export interface CliOAuthFailedData {
  status: "failed";
}

export type CliOAuthPollData = CliOAuthFailedData | CliOAuthPendingData | CliOAuthReadyData;

export interface CliOAuthClient {
  init(input: CliOAuthInitInput, options?: HttpClientRunOptions): Promise<CliOAuthInitData>;
  poll(input: CliOAuthPollInput, options?: HttpClientRunOptions): Promise<CliOAuthPollData>;
}

export class CliOAuthError extends Error {
  readonly businessCode?: number;
  readonly httpStatus?: number;

  constructor(message: string, details: { businessCode?: number; httpStatus?: number } = {}) {
    super(message);
    this.name = "CliOAuthError";
    this.businessCode = details.businessCode;
    this.httpStatus = details.httpStatus;
  }
}

export function createCliOAuthClient(_options: CliOAuthClientOptions): CliOAuthClient {
  // 本产品只使用自配 Provider，不走独立 CLI 的官方账号设备授权。
  const unavailable = async (): Promise<never> => { throw new CliOAuthError("Product account login is disabled in ZCodium"); };
  return { init: unavailable, poll: unavailable };
}

export function createCliOAuthPollToken(): string {
  return randomBytes(POLL_TOKEN_BYTES).toString("hex");
}

import type { ModelResponsesContinuation } from "@zcode/contracts";
import type { RunModelTextRequestOptions, RuntimeModelTextResult } from "../types.js";

export type ExecuteResponsesRequest = (
  projected: RunModelTextRequestOptions,
  continuation?: ModelResponsesContinuation,
) => Promise<RuntimeModelTextResult>;

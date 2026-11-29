import type { ExecuteResponsesRequest } from "./contract.js";

export const successfulRequestExample: ExecuteResponsesRequest = async (_options, continuation) => {
  continuation?.onResponseId("resp_example");
  return { finishReason: "stop", text: "response", usage: {} };
};

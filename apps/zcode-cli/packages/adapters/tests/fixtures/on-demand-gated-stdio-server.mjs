// 真实 stdio MCP fixture：收到 initialize 后等待 gate 文件再响应，用于验证 caller 取消时
// adapter 的共享启动任务仍在运行。只实现 legacy JSON-RPC 的最小工具/资源集合。
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const pidPath = process.env.MCP_PID_PATH;
if (pidPath) appendFileSync(pidPath, `${process.pid}\n`);

const gatePath = process.env.MCP_GATE_PATH;
const failOncePath = process.env.MCP_FAIL_ONCE_PATH;
const elicitOncePath = process.env.MCP_ELICIT_ONCE_PATH;

const waitForGate = async () => {
  if (!gatePath) return;
  while (!existsSync(gatePath)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const result = (id, value) => send({ jsonrpc: "2.0", id, result: value });
const error = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

const pendingServerRequests = new Map();
const request = (id, method, params) =>
  new Promise((resolve) => {
    pendingServerRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });

const tools = [
  {
    name: "ping",
    description: "gated ping",
    inputSchema: { type: "object", properties: {} },
  },
];

const input = createInterface({ input: process.stdin });
input.on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  // client 对 server 请求的响应没有 method；唤醒对应的挂起请求。
  if (message.id !== undefined && message.method === undefined) {
    const settle = pendingServerRequests.get(message.id);
    if (settle) {
      pendingServerRequests.delete(message.id);
      settle(message);
    }
    return;
  }
  if (message.id === undefined) return;

  if (message.method === "initialize") {
    await waitForGate();
    if (failOncePath) {
      let failedBefore = false;
      try {
        readFileSync(failOncePath);
        failedBefore = true;
      } catch {
        failedBefore = false;
      }
      if (!failedBefore) {
        appendFileSync(failOncePath, "failed\n");
        error(message.id, -32603, "gated initialization failure");
        return;
      }
    }
    result(message.id, {
      protocolVersion: "2025-11-25",
      serverInfo: { name: "on-demand-gated", version: "1.0.0" },
      capabilities: { tools: {}, resources: { subscribe: true } },
    });
    return;
  }

  if (message.method === "tools/list") {
    result(message.id, { tools });
    return;
  }
  if (message.method === "tools/call") {
    if (elicitOncePath) {
      let elicitedBefore = false;
      try {
        readFileSync(elicitOncePath);
        elicitedBefore = true;
      } catch {
        elicitedBefore = false;
      }
      if (!elicitedBefore) {
        appendFileSync(elicitOncePath, "elicited\n");
        await request("elicit-1", "elicitation/create", {
          message: "confirm gated operation",
          requestedSchema: { type: "object", properties: {} },
        });
      }
    }
    result(message.id, { content: [{ type: "text", text: "pong" }] });
    return;
  }
  if (message.method === "resources/list") {
    result(message.id, { resources: [] });
    return;
  }
  if (message.method === "resources/templates/list") {
    result(message.id, { resourceTemplates: [] });
    return;
  }
  if (message.method === "resources/subscribe" || message.method === "resources/unsubscribe") {
    result(message.id, {});
    return;
  }
  if (message.method === "ping") {
    result(message.id, {});
    return;
  }
  error(message.id, -32601, `Method not found: ${String(message.method)}`);
});

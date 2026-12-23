// PMM 独立只读 MCP Server（Cloudflare Worker）
// - 通过 Grafana 数据源代理访问 PMM 2.x/3.x：Prometheus 指标、ClickHouse Query Analytics（pmm.metrics）
// - Streamable HTTP + JSON-RPC 2.0，单次 POST、无会话
// - 鉴权：透传请求头 Authorization: Bearer <PMM Grafana service account token>，Worker 不保存令牌
// - 只读：20 个查询类工具，不包含静默/标注等写操作

import {
  audit, BodyLimitError, boundedJson, MAX_BATCH_ITEMS, MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES, PmmError, readBoundedText,
} from "./guardrails.js";
import { getConfig, readBearer } from "./upstream.js";
import { toolDefinitions } from "./tools.js";

const SERVER_NAME = "pmm-mcp";
const SERVER_VERSION = "1.1.0";
const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS =
  "PMM 独立只读 MCP Server：查询 PMM 的慢 SQL（Query Analytics）、PromQL 指标、服务状态、告警、静默、仪表盘与标注。" +
  "在 MCP 连接上配置 Authorization: Bearer <PMM Grafana 服务账号令牌>；不提供任何写操作。";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
};

const jsonText = (body, status = 200) =>
  new Response(body, {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS },
  });

const json = (obj, status = 200) => jsonText(JSON.stringify(obj), status);

const toolResult = (value, isError) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  isError,
});

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } });

const TOOL_MAP = new Map(toolDefinitions.map(tool => [tool.name, tool]));
const RESPONSE_LIMIT_MESSAGE = "Response exceeds 8 MiB; narrow the query or split the batch";

async function executeTool(name, args, ctx) {
  const tool = TOOL_MAP.get(name);
  if (!tool) {
    audit("tool_call", "unknown_tool");
    return toolResult("未知工具。", true);
  }
  if (!ctx.token) {
    audit("tool_call", "missing_auth", { tool: tool.name });
    return toolResult("缺少 Authorization: Bearer <PMM Grafana service account token>", true);
  }
  try {
    const value = await tool.handler(args || {}, ctx);
    const result = toolResult(value, false);
    audit("tool_call", "ok", { tool: tool.name });
    return result;
  } catch (error) {
    const known = error instanceof PmmError;
    audit("tool_call", known ? error.category : "internal_error", {
      tool: tool.name,
      upstreamStatus: known && error.status ? error.status : undefined,
    });
    return toolResult(known ? `工具执行失败：${error.message}` : "工具执行失败。", true);
  }
}

function handleRpc(id, method, params) {
  if (method.startsWith("notifications/")) return null;
  if (method === "initialize") {
    const requested = params.protocolVersion;
    const version = SUPPORTED_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION;
    return rpcResult(id, {
      protocolVersion: version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: INSTRUCTIONS,
    });
  }
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") {
    return rpcResult(id, {
      tools: toolDefinitions.map(({ name, description, inputSchema }) => ({
        name, description, inputSchema,
        // Raw SQL is caller-authored; the existing text filter does not establish
        // upstream read-only authorization. MCP's default readOnlyHint is false.
        ...(name === "pmm_qan_sql" ? {} : { annotations: { readOnlyHint: true } }),
      })),
    });
  }
  return rpcError(id, -32601, "Method not found");
}

export default {
  async fetch(request, env) {
    const cfg = getConfig(env);
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      const payload = { ok: true, service: SERVER_NAME, version: SERVER_VERSION, tools: toolDefinitions.length };
      return json(payload);
    }
    if (request.method !== "POST") {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method Not Allowed: use POST" } }, 405);
    }
    if (url.pathname !== "/mcp" && url.pathname !== "/") {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32004, message: "Not Found: use /mcp" } }, 404);
    }
    let payload;
    try {
      payload = JSON.parse(await readBoundedText(request, MAX_REQUEST_BYTES));
    } catch (error) {
      if (error instanceof BodyLimitError) {
        audit("rpc_request", "body_limit");
        return json(rpcError(null, -32010, "Request body exceeds 64 KiB"), 413);
      }
      audit("rpc_request", "parse_error");
      return json(rpcError(null, -32700, "Parse error"), 400);
    }
    const batch = Array.isArray(payload);
    const messages = batch ? payload : [payload];
    if (messages.length > MAX_BATCH_ITEMS) {
      audit("rpc_request", "batch_limit");
      return json(rpcError(null, -32011, "Batch exceeds 8 requests"), 413);
    }
    if (messages.length === 0) return json(rpcError(null, -32600, "Invalid Request"), 400);

    const token = readBearer(request);
    const ctx = { cfg, token };
    const responses = [];
    let responseBytes = batch ? 2 : 0;
    for (const msg of messages) {
      const { id, method } = msg || {};
      const invalidId = id !== undefined && id !== null && typeof id !== "string" && !Number.isFinite(id);
      let out;

      if (invalidId || msg?.jsonrpc !== "2.0" || typeof method !== "string" || !method) {
        out = rpcError(invalidId ? null : id, -32600, "Invalid Request");
      } else if (id === undefined) {
        // Notifications must not trigger PMM reads or consume upstream capacity.
        continue;
      } else {
        const params = msg.params && typeof msg.params === "object" ? msg.params : {};
        if (method === "tools/call") {
          const name = typeof params.name === "string" ? params.name : "";
          const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
          out = rpcResult(id, await executeTool(name, args, ctx));
        } else {
          out = handleRpc(id, method, params);
        }
      }
      if (out === null) continue;

      const availableBytes = MAX_RESPONSE_BYTES - responseBytes - (responses.length ? 1 : 0);
      try {
        const { body, bytes } = boundedJson(out, availableBytes);
        responseBytes = MAX_RESPONSE_BYTES - availableBytes + bytes;
        responses.push(body);
      } catch (error) {
        if (!(error instanceof BodyLimitError)) throw error;
        audit("rpc_response", "body_limit");
        return json(rpcError(null, -32012, RESPONSE_LIMIT_MESSAGE));
      }
    }

    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: CORS });
    }
    return jsonText(batch ? `[${responses.join(",")}]` : responses[0]);
  },
};

export { toolDefinitions, validateSelect } from "./tools.js";

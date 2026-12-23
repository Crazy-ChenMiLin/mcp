import { canUse } from "./access.js";
import { validateToolArguments } from "./validate.js";
import { PayloadLimitError } from "./limits.js";
import { callMethod } from "./upstream.js";

const encoder = new TextEncoder();

export function audit(tool, outcome, start) {
  // Only catalog-owned labels and fixed outcomes; never arguments, identities, URLs or upstream text.
  console.log(JSON.stringify({ event: "mcp_tool_call", tool: tool?.name ?? "unknown", outcome, durationMs: Date.now() - start }));
}

function toolResult(value, isError) {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    isError,
  };
}

function genericRequest(tool, args) {
  let path = tool.pathTemplate;
  for (const param of tool.pathParams) {
    path = path.replaceAll(`{${param}}`, encodeURIComponent(String(args.path[param])));
  }
  return { method: tool.method, path, query: args.query, body: args.body };
}

export async function executeTool(tool, args, apiBase, policy) {
  const start = Date.now();
  const finish = (outcome, message, isError = true) => {
    audit(tool, outcome, start);
    return toolResult(message, isError);
  };
  if (!canUse(tool, policy)) return finish("denied", "工具不可用；请查看 tools/list。");
  try {
    if (encoder.encode(JSON.stringify(args)).byteLength > 16 * 1024) return finish("invalid_arguments", "参数过大（上限 16 KiB）。");
  } catch {
    return finish("invalid_arguments", "参数嵌套过深。");
  }
  const validationError = validateToolArguments(tool.inputSchema, args);
  if (validationError) return finish("invalid_arguments", "参数校验失败：" + validationError);
  if ((tool.pathParams ?? []).some((param) => /^\.{1,2}$|[\/\\%\p{Cc}]/u.test(String(args.path[param])))) {
    return finish("invalid_arguments", "参数校验失败：路径参数不是有效的单一路径段。");
  }
  try {
    const request = tool.request ? tool.request(args) : genericRequest(tool, args);
    const result = await callMethod(request, apiBase, tool.access === "public" ? "" : policy.authorization);
    return result.ok
      ? finish("success", result.body, false)
      : finish(`upstream_${result.status}`, "上游接口返回 HTTP " + result.status + "。");
  } catch (error) {
    return error instanceof PayloadLimitError
      ? finish("response_limit", "上游结果超出限制，请缩小查询范围（256 KiB，每个 JSON 数组最多 100 项）。")
      : finish("upstream_error", "工具执行失败；请检查参数或稍后重试。");
  }
}

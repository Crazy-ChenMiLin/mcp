import { TOOLS } from "./catalog.js";

function selection(value) {
  return value == null ? null : new Set(String(value).split(",").map((item) => item.trim()).filter(Boolean));
}

export function requestPolicy(env, headers = new Headers()) {
  const authorization = headers.get("Authorization") || "";
  const pinned = env?.ZG_MCP_PINNED_BEARER;
  const protectedConnection = authorization.length <= 8192 && /^Bearer [A-Za-z0-9._~+/=-]+$/i.test(authorization);
  const readonlyHeader = headers.get("X-MCP-Readonly");
  return {
    authorization,
    // A malformed header may tighten the policy, but no client header may grant writes.
    readOnly: env?.ZG_MCP_READ_ONLY !== "false" || (readonlyHeader !== null && !/^(false|0)$/i.test(readonlyHeader.trim())),
    protectedConnection: protectedConnection && (pinned === undefined || (Boolean(pinned) && authorization.slice(7) === pinned)),
    reads: selection(env?.ZG_MCP_AUTH_TOOLS),
    writes: selection(env?.ZG_MCP_WRITE_TOOLS),
    fixedToolsets: selection(env?.ZG_MCP_TOOLSETS),
    toolsets: selection(headers.get("X-MCP-Toolsets")),
    names: selection(headers.get("X-MCP-Tools")),
  };
}

export function canUse(tool, policy) {
  if (!tool || (policy.fixedToolsets && !policy.fixedToolsets.has(tool.toolset)) ||
      (policy.toolsets && !policy.toolsets.has(tool.toolset)) || (policy.names && !policy.names.has(tool.name))) return false;
  if (!tool.annotations.readOnlyHint) return !policy.readOnly && policy.protectedConnection && policy.writes?.has(tool.name) === true;
  return tool.access === "public" || (policy.protectedConnection && policy.reads?.has(tool.name) === true);
}

export function defaultToolCount(env) {
  const policy = requestPolicy(env);
  return TOOLS.filter((tool) => canUse(tool, policy)).length;
}

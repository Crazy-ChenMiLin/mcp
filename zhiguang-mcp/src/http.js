export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, X-MCP-Readonly, X-MCP-Tools, X-MCP-Toolsets",
};

export const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS } });

export const text = (body, status = 200, contentType = "text/plain; charset=utf-8") =>
  new Response(body, { status, headers: { "Content-Type": contentType, ...CORS } });

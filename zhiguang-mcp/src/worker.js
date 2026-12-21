// 知光独立 MCP Server（Cloudflare Worker）
// - 独立服务，不依赖知光后端代码；通过 HTTPS 调用知光的公开 HTTP 接口
// - 支持 MCP Streamable HTTP + JSON-RPC 2.0（单次 POST，无 SSE）
// - 工具：7 个精选只读工具 + 其余全部 /api/v1 接口（排除流式 SSE、内部接口与 MCP 自身）
// - 鉴权：请求头 Authorization 透传；单个工具可传 arguments.accessToken 覆盖
// 构建：node scripts/build.mjs 会把 CATALOG 注入为真实数组

const CATALOG = /*__CATALOG__*/ [];

const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_NAME = "zhiguang-mcp";
const SERVER_VERSION = "1.0.0";
const UPSTREAM_TIMEOUT_MS = 30000;
const INSTRUCTIONS =
  "知光独立 MCP Server。7 个精选只读工具直接调知光公开接口；其余为知光 /api/v1 全量接口工具（名称=operationId），" +
  "需要登录的接口请在 MCP 连接上配置 Authorization: Bearer <accessToken>，或在 arguments.accessToken 传入。" +
  "工具参数：path / query / body / accessToken。";

const FRIENDLY = [
  {
    name: "search_posts",
    description: "在知光社区搜索公开知文。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词" },
        size: { type: "integer", minimum: 1, maximum: 20, description: "返回条数，默认 5" },
        tags: { type: "string", description: "标签过滤，逗号分隔，可选" },
        priceType: { type: "string", enum: ["all", "free", "paid"], description: "价格筛选，默认 all" },
      },
      required: ["query"],
    },
    request: (args) => {
      const query = {};
      query.q = requireString(args, "query");
      query.size = clamp(intArg(args, "size", 5), 1, 20);
      if (args.tags) query.tags = String(args.tags);
      if (args.priceType) query.priceType = String(args.priceType);
      return { method: "GET", path: "/api/v1/search", query };
    },
  },
  {
    name: "get_post",
    description: "按 ID 读取知文详情；付费知文仅返回标题与摘要。",
    inputSchema: {
      type: "object",
      properties: { postId: { type: "integer", description: "知文 ID" } },
      required: ["postId"],
    },
    request: (args) => ({ method: "GET", path: `/api/v1/knowposts/detail/${encodeURIComponent(String(requireInt(args, "postId")))}` }),
  },
  {
    name: "get_post_markdown",
    description: "按 ID 读取公开知文 Markdown 原文；付费未解锁只返回摘要。",
    inputSchema: {
      type: "object",
      properties: { postId: { type: "integer", description: "知文 ID" } },
      required: ["postId"],
    },
    request: (args) => ({ method: "GET", path: `/api/v1/geo/posts/${encodeURIComponent(String(requireInt(args, "postId")))}.md` }),
  },
  {
    name: "get_feed",
    description: "分页读取知光首页公开知文流。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        size: { type: "integer", minimum: 1, maximum: 50, description: "每页条数，默认 10" },
        priceType: { type: "string", enum: ["all", "free", "paid"], description: "价格筛选，默认 all" },
      },
    },
    request: (args) => {
      const query = {
        page: Math.max(intArg(args, "page", 1), 1),
        size: clamp(intArg(args, "size", 10), 1, 50),
      };
      if (args.priceType) query.priceType = String(args.priceType);
      return { method: "GET", path: "/api/v1/knowposts/feed", query };
    },
  },
  {
    name: "list_news",
    description: "分页读取抓取的资讯 Feed。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        size: { type: "integer", minimum: 1, maximum: 50, description: "每页条数，默认 20" },
        channel: { type: "string", description: "来源频道，可选" },
      },
    },
    request: (args) => {
      const query = {
        page: Math.max(intArg(args, "page", 1), 1),
        size: clamp(intArg(args, "size", 20), 1, 50),
      };
      if (args.channel) query.channel = String(args.channel);
      return { method: "GET", path: "/api/v1/know-posts-bot/feed", query };
    },
  },
  {
    name: "list_news_channels",
    description: "读取资讯来源频道及各自条数。",
    inputSchema: { type: "object", properties: {} },
    request: () => ({ method: "GET", path: "/api/v1/know-posts-bot/channels" }),
  },
  {
    name: "get_site_directory",
    description: "读取 llmstxt.org 格式的站点目录（站点介绍与最新公开知文）。",
    inputSchema: { type: "object", properties: {} },
    request: () => ({ method: "GET", path: "/api/v1/geo/llms.txt" }),
  },
];

const FRIENDLY_MAP = new Map(FRIENDLY.map((t) => [t.name, t]));
const GENERIC_MAP = new Map(CATALOG.map((t) => [t.name, t]));

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS } });

const text = (body, status = 200, contentType = "text/plain; charset=utf-8") =>
  new Response(body, { status, headers: { "Content-Type": contentType, ...CORS } });

function toolResult(value, isError) {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    isError,
  };
}

function normalizeRpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } };
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function handleRpc(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return normalizeRpcError(null, -32600, "Invalid Request");
  }
  const id = msg.id;
  const method = msg.method;
  if (typeof method !== "string" || !method) {
    return id === undefined ? null : normalizeRpcError(id, -32600, "Invalid Request: method required");
  }
  if (method.startsWith("notifications/")) return null;
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};
  if (method === "initialize") {
    const requested = String(params.protocolVersion || "");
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
    const tools = [...FRIENDLY, ...CATALOG].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    return rpcResult(id, { tools });
  }
  // tools/call 在 fetch 中统一异步处理
  return normalizeRpcError(id, -32601, "Method not found: " + method);
}

function requireString(args, key) {
  if (typeof args[key] !== "string" || !args[key].trim()) throw new Error("参数 " + key + " 必须是非空字符串");
  return args[key].trim();
}

function intArg(args, key, fallback) {
  if (args[key] === undefined || args[key] === null) return fallback;
  const n = Number(args[key]);
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error("参数 " + key + " 必须是整数");
  return n;
}

function requireInt(args, key) {
  if (args[key] === undefined || args[key] === null || args[key] === "") throw new Error("参数 " + key + " 必须是整数");
  return intArg(args, key, 0);
}

function clamp(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

async function callMethod({ method, path, query, body }, apiBase, authorization, accessToken) {
  let url = apiBase.replace(/\/+$/, "") + path;
  if (query && typeof query === "object") {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) v.forEach((it) => usp.append(k, String(it)));
      else usp.append(k, String(v));
    }
    const qs = usp.toString();
    if (qs) url += (url.includes("?") ? "&" : "?") + qs;
  }
  const headers = { Accept: "*/*" };
  let token = accessToken || authorization || "";
  if (typeof token === "string" && token.trim()) {
    token = token.trim();
    headers.Authorization = token.startsWith("Bearer ") ? token : "Bearer " + token;
  }
  if ((method === "GET" || method === "HEAD") && body !== undefined && body !== null) {
    throw new Error(method + " 接口不接受 body");
  }
  const init = { method, headers };
  if (body !== undefined && body !== null) {
    headers["Content-Type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { ...init, signal: controller.signal });
    const bodyText = await resp.text();
    return { status: resp.status, body: bodyText, contentType: resp.headers.get("content-type") || "" };
  } catch (e) {
    if (e && (e.name === "AbortError" || e.name === "TimeoutError")) {
      throw new Error("上游接口超时（" + Math.round(UPSTREAM_TIMEOUT_MS / 1000) + "s）");
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function executeGeneric(spec, args, apiBase, authorization) {
  try {
    let path = spec.pathTemplate;
    const pathArgs = args.path && typeof args.path === "object" ? args.path : {};
    for (const p of spec.pathParams || []) {
      const v = pathArgs[p];
      if (v === undefined || v === null) throw new Error("缺少路径参数：" + p);
      path = path.split("{" + p + "}").join(encodeURIComponent(String(v)));
    }
    const query = args.query && typeof args.query === "object" ? args.query : undefined;
    const body = args.body;
    const res = await callMethod({ method: spec.method, path, query, body }, apiBase, authorization, args.accessToken);
    if (res.status >= 400) {
      return toolResult("HTTP " + res.status + "：" + res.body.slice(0, 4000), true);
    }
    return toolResult(res.body, false);
  } catch (e) {
    return toolResult("工具执行失败：" + (e && e.message ? e.message : String(e)), true);
  }
}

// ── 状态聚合（GET /status）──────────────────────────────────────────
// 网站 /mcp 与 /sites 共用：由 Worker 在服务端并行探测 MCP 与站点，
// 浏览器不接触任何密钥。MCP 自身的 /health 保持轻量，只报本 Worker。
const STATUS_TIMEOUT_MS = 8000;
const SITE_CATALOG_TIMEOUT_MS = 5000;
const STATUS_CACHE_SECONDS = 15;
const STATUS_CACHE_CONTROL = "public, max-age=" + STATUS_CACHE_SECONDS;
const STATUS_CLIENT_CACHE_CONTROL = "no-store";
const PMM_HEALTH_URL = "https://pmm-mcp.chenmilin.xyz/health";
const PMM_SERVICE = "pmm-mcp";
const PMM_TOOLS = 20;
const MAGPIE_MCP_URL = "https://api.chenmilin.xyz/mcp/magpie/memory";
const SITE_PROBE_HEADERS = {
  Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
  "User-Agent": "chenmilin-status/1.0",
};

function statusFailure(e) {
  return e && (e.name === "AbortError" || e.name === "TimeoutError") ? "timeout" : "offline";
}

async function timedRequest(url, init, timeoutMs = STATUS_TIMEOUT_MS, readBody = true) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const response = await fetch(url, { redirect: "follow", ...init, signal: controller.signal });
    let body = "";
    if (readBody) {
      body = await response.text();
    } else if (response.body) {
      await response.body.cancel();
    }
    return { status: response.status, ok: response.ok, body, latencyMs: Date.now() - startedAt };
  } catch (e) {
    e.latency = Date.now() - startedAt;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function probeHealthJson(url, expectedService, expectedTools) {
  try {
    const { status, ok, body, latencyMs } = await timedRequest(url, { headers: { Accept: "application/json" } });
    let data = null;
    try { data = JSON.parse(body); } catch { /* non-JSON → invalid */ }
    const tools = data && typeof data.tools === "number" ? data.tools : null;
    const valid = ok && data && data.ok === true
      && (!expectedService || data.service === expectedService)
      && (expectedTools === undefined || tools === expectedTools);
    return { status: valid ? "online" : "invalid", httpStatus: status, tools, latencyMs };
  } catch (e) {
    return { status: statusFailure(e), httpStatus: null, tools: null, latencyMs: e && typeof e.latency === "number" ? e.latency : null };
  }
}

async function probeMagpieMcp(env) {
  const url = (env && env.MAGPIE_STATUS_URL) || MAGPIE_MCP_URL;
  const token = env && env.MAGPIE_STATUS_TOKEN ? String(env.MAGPIE_STATUS_TOKEN).trim() : "";
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (token) headers.Authorization = "Bearer " + token;
  try {
    const { status, ok, body, latencyMs } = await timedRequest(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    let data = null;
    try { data = JSON.parse(body); } catch { /* keep null */ }
    const tools = data && data.result && Array.isArray(data.result.tools) ? data.result.tools.length : null;
    const authError = !!(data && data.error && (data.error.type === "authentication_error" || data.error.type === "permission_error"));
    if (!token && (status === 401 || status === 403)) {
      // 未配置状态密钥时，网关返回的“缺少 key”错误恰好证明网关在线；
      // 这只说明服务在线，不代表某个用户的 key 可用。
      return { status: authError ? "online" : "invalid", httpStatus: status, tools: null, latencyMs, authRequired: authError };
    }
    if (ok && tools !== null) return { status: "online", httpStatus: status, tools, latencyMs };
    if (status === 401 || status === 403) return { status: "invalid", httpStatus: status, tools: null, latencyMs };
    return { status: status >= 500 ? "invalid" : "offline", httpStatus: status, tools, latencyMs };
  } catch (e) {
    return { status: statusFailure(e), httpStatus: null, tools: null, latencyMs: e && typeof e.latency === "number" ? e.latency : null };
  }
}

async function probeSite(site) {
  try {
    const { status, latencyMs } = await timedRequest(
      site.url,
      { method: "GET", headers: SITE_PROBE_HEADERS },
      STATUS_TIMEOUT_MS,
      false,
    );
    return { id: site.id, status: status >= 500 ? "invalid" : "online", httpStatus: status, latencyMs };
  } catch (e) {
    return { id: site.id, status: statusFailure(e), httpStatus: null, latencyMs: e && typeof e.latency === "number" ? e.latency : null };
  }
}

async function probeSites(apiBase) {
  try {
    const base = apiBase.replace(/\/+$/, "");
    const { body } = await timedRequest(
      base + "/api/v1/sites",
      { headers: { Accept: "application/json" } },
      SITE_CATALOG_TIMEOUT_MS,
    );
    const catalog = JSON.parse(body);
    const items = Array.isArray(catalog && catalog.items) ? catalog.items : [];
    return await Promise.all(items.map((site) =>
      site && site.status === "current"
        ? Promise.resolve({ id: site.id, status: "current", httpStatus: null, latencyMs: null })
        : probeSite(site)
    ));
  } catch {
    return [];
  }
}

async function buildStatusPayload(env, apiBase) {
  const [pmm, magpie, sites] = await Promise.all([
    probeHealthJson((env && env.PMM_HEALTH_URL) || PMM_HEALTH_URL, PMM_SERVICE, PMM_TOOLS),
    probeMagpieMcp(env),
    probeSites(apiBase),
  ]);
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    mcp: [
      { id: "zhiguang", status: "online", httpStatus: null, tools: FRIENDLY.length + CATALOG.length, latencyMs: 0 },
      { id: "pmm", ...pmm },
      { id: "magpie-memory", ...magpie },
    ],
    sites,
  };
}

async function statusResponse(request, apiBase, env) {
  // Cloudflare Cache API 缓存 15 秒，避免页面每次刷新都放大成十几次外部探测；
  // 本地/测试环境没有 caches 时直接实时探测。
  // 返回给客户端时强制 no-store：Cache API 命中时 Cloudflare 可能按站点
  // Browser Cache TTL（当前 4h）改写 Cache-Control，浏览器若缓存状态页会长期看不到新结果。
  const cache = typeof caches !== "undefined" && caches && caches.default ? caches.default : null;
  const cacheKey = new Request(new URL("/status", request.url).toString(), { method: "GET" });
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set("Cache-Control", STATUS_CLIENT_CACHE_CONTROL);
      return new Response(cached.body, { status: cached.status, headers });
    }
  }
  const cacheable = json(await buildStatusPayload(env, apiBase));
  cacheable.headers.set("Cache-Control", STATUS_CACHE_CONTROL);
  if (cache) {
    try { await cache.put(cacheKey, cacheable.clone()); } catch { /* cache is best-effort */ }
  }
  const headers = new Headers(cacheable.headers);
  headers.set("Cache-Control", STATUS_CLIENT_CACHE_CONTROL);
  return new Response(cacheable.body, { status: cacheable.status, headers });
}

export default {
  async fetch(request, env) {
    const apiBase = (env && env.ZG_API_BASE) || "https://web.chenmilin.xyz";
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      const payload = { ok: true, service: SERVER_NAME, version: SERVER_VERSION, tools: FRIENDLY.length + CATALOG.length };
      return text(JSON.stringify(payload), 200, "application/json; charset=utf-8");
    }
    if (request.method === "GET" && (url.pathname === "/status" || url.pathname === "/status/")) {
      return statusResponse(request, apiBase, env);
    }
    if (request.method !== "POST") {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method Not Allowed: use POST" } }, 405);
    }
    if (url.pathname !== "/mcp" && url.pathname !== "/") {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32004, message: "Not Found: use /mcp" } }, 404);
    }
    let payload;
    try {
      payload = await request.json();
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    const authorization = request.headers.get("Authorization") || "";
    const messages = Array.isArray(payload) ? payload : [payload];
    const responses = [];
    const hasId = (m) => m !== null && typeof m === "object" && Object.prototype.hasOwnProperty.call(m, "id");
    for (const msg of messages) {
      const id = msg && typeof msg === "object" ? msg.id : undefined;
      const notify = msg !== null && typeof msg === "object" && !Array.isArray(msg) && !hasId(msg);
      const method = msg && typeof msg === "object" ? msg.method : undefined;
      const params = msg && msg.params && typeof msg.params === "object" ? msg.params : {};

      if (method === "tools/call") {
        const name = String(params.name || "");
        const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const friendly = FRIENDLY_MAP.get(name);
        if (friendly) {
          let result;
          try {
            const req = friendly.request(args);
            const res = await callMethod(req, apiBase, authorization, args.accessToken);
            result = res.status >= 400
              ? toolResult("HTTP " + res.status + "：" + res.body.slice(0, 4000), true)
              : toolResult(res.body, false);
          } catch (e) {
            result = toolResult("工具执行失败：" + (e && e.message ? e.message : String(e)), true);
          }
          if (!notify) responses.push(rpcResult(id, result));
          continue;
        }
        const generic = GENERIC_MAP.get(name);
        if (generic) {
          const result = await executeGeneric(generic, args, apiBase, authorization);
          if (!notify) responses.push(rpcResult(id, result));
          continue;
        }
        if (!notify) responses.push(rpcResult(id, toolResult("工具执行失败：未知工具：" + name, true)));
        continue;
      }

      const out = handleRpc(msg);
      if (out !== null && !notify) responses.push(out);
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: CORS });
    }
    if (Array.isArray(payload)) return json(responses);
    return json(responses[0]);
  },
};

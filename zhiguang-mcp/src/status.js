import { defaultToolCount } from "./access.js";
import { json } from "./http.js";
import { boundedText, MAX_RESPONSE_BYTES } from "./limits.js";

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
      body = await boundedText(response, MAX_RESPONSE_BYTES);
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
      redirect: "manual",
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
      { id: "zhiguang", status: "online", httpStatus: null, tools: defaultToolCount(env), latencyMs: 0 },
      { id: "pmm", ...pmm },
      { id: "magpie-memory", ...magpie },
    ],
    sites,
  };
}

export async function statusResponse(request, apiBase, env) {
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

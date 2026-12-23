import { BodyLimitError, discardBody, MAX_UPSTREAM_BYTES, PmmError, readBoundedText } from "./guardrails.js";

const UPSTREAM_TIMEOUT_MS = 25000;

export function getConfig(env) {
  const base = String(env?.PMM_URL || "https://sql.chenmilin.xyz").replace(/\/+$/, "");
  return {
    base,
    metricsUid: String(env?.PMM_METRICS_UID || "PA58DA793C7250F1B"),
    clickhouseUid: String(env?.PMM_CLICKHOUSE_UID || "PDEE91DDB90597936"),
  };
}

export function readBearer(request) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^\s*Bearer\s+(.+?)\s*$/i);
  return match ? match[1] : "";
}

function buildUrl(base, path, query) {
  const url = new URL(base + path);
  if (query && typeof query === "object") {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.append(key, String(value));
      }
    }
  }
  return url;
}

export async function pmmFetch(cfg, token, method, path, { query, body } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const url = buildUrl(cfg.base, path, query);
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(url.toString(), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      redirect: "manual",
    });
    if (!response.ok) {
      discardBody(response);
      if (response.status >= 300 && response.status < 400) {
        throw new PmmError("PMM 返回重定向；未跟随，请检查 PMM_URL。", response.status, "upstream_redirect");
      }
      throw new PmmError(`PMM 返回 HTTP ${response.status}。`, response.status, "upstream_http");
    }
    const raw = await readBoundedText(response, MAX_UPSTREAM_BYTES);
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new PmmError("PMM 返回无效 JSON。", 0, "upstream_invalid_json");
    }
  } catch (error) {
    if (error instanceof PmmError) throw error;
    if (error instanceof BodyLimitError) {
      throw new PmmError("PMM 响应超过 8 MiB 上限；请缩小查询范围。", 0, "upstream_body_limit");
    }
    if (controller.signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw new PmmError(`PMM 请求超时（${UPSTREAM_TIMEOUT_MS / 1000}s）。`, 0, "upstream_timeout");
    }
    throw new PmmError("PMM 请求失败。", 0, "upstream_network");
  } finally {
    clearTimeout(timer);
  }
}

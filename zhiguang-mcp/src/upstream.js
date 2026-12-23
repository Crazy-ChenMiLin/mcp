import { boundedText, MAX_RESPONSE_BYTES, enforceResponseBudget } from "./limits.js";

const UPSTREAM_TIMEOUT_MS = 30000;

export function upstreamOrigin(env) {
  const url = new URL(env?.ZG_API_BASE ?? "https://web.chenmilin.xyz");
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("ZG_API_BASE 必须为 HTTPS origin");
  }
  return url.origin;
}

export async function callMethod({ method, path, query, body }, apiBase, authorization) {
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
  if (authorization) headers.Authorization = authorization;
  const init = { method, headers, redirect: "manual" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { ...init, signal: controller.signal });
    if (!resp.ok) {
      void resp.body?.cancel().catch(() => {});
      return { status: resp.status, ok: false };
    }
    const bodyText = await boundedText(resp, MAX_RESPONSE_BYTES);
    enforceResponseBudget(bodyText, resp.headers.get("content-type") || "");
    return { ok: true, body: bodyText };
  } catch (e) {
    if (e && (e.name === "AbortError" || e.name === "TimeoutError")) {
      throw new Error("上游接口超时（" + Math.round(UPSTREAM_TIMEOUT_MS / 1000) + "s）");
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

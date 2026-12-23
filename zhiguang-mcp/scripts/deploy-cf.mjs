// 部署独立 MCP Server 到 Cloudflare Workers（直连 CF API，不依赖 wrangler）。
// 环境变量：CLOUDFLARE_ACCOUNT_ID、CLOUDFLARE_EMAIL + CLOUDFLARE_API_KEY（或 CLOUDFLARE_API_TOKEN）
// 可选：MCP_WORKER_NAME、MCP_HOSTNAME、MCP_ZONE_ID/MCP_ZONE_NAME、ZG_API_BASE
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist", "worker.js");
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const EMAIL = process.env.CLOUDFLARE_EMAIL;
const KEY = process.env.CLOUDFLARE_API_KEY;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const WORKER = process.env.MCP_WORKER_NAME || "zhiguang-mcp";
const HOSTNAME = process.env.MCP_HOSTNAME || "mcp.chenmilin.xyz";
const ZONE_NAME = process.env.MCP_ZONE_NAME || "chenmilin.xyz";
const API_BASE = process.env.ZG_API_BASE || "https://web.chenmilin.xyz";
let ZONE_ID = process.env.MCP_ZONE_ID || "";

if (!ACCOUNT) throw new Error("缺少 CLOUDFLARE_ACCOUNT_ID");
if (!fs.existsSync(DIST)) throw new Error("先运行 node scripts/build.mjs 生成 dist/worker.js");
const authHeaders = TOKEN && !KEY ? { Authorization: `Bearer ${TOKEN}` } : { "X-Auth-Email": EMAIL, "X-Auth-Key": KEY };
if (!TOKEN && (!EMAIL || !KEY)) throw new Error("缺少 CLOUDFLARE_API_KEY/CLOUDFLARE_EMAIL 或 CLOUDFLARE_API_TOKEN");

async function cf(url, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${url}`, { ...init, headers: { ...authHeaders, ...(init.headers || {}) } });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { ok: res.ok, status: res.status, data };
}

if (!ZONE_ID) {
  const zones = await cf(`/zones?name=${encodeURIComponent(ZONE_NAME)}`);
  ZONE_ID = zones.data?.result?.[0]?.id;
  if (!ZONE_ID) throw new Error(`找不到 zone ${ZONE_NAME}: ${JSON.stringify(zones.data).slice(0, 300)}`);
}

const code = fs.readFileSync(DIST, "utf8");
const metadata = {
  main_module: "worker.js",
  compatibility_date: "2026-01-01",
  // Keep Worker secrets (e.g. MAGPIE_STATUS_TOKEN) when redeploying script text.
  keep_bindings: ["secret_text"],
  observability: { enabled: true, logs: { enabled: true, invocation_logs: false } },
  bindings: [
    { type: "plain_text", name: "ZG_API_BASE", text: API_BASE },
    ...["ZG_MCP_READ_ONLY", "ZG_MCP_TOOLSETS", "ZG_MCP_AUTH_TOOLS", "ZG_MCP_WRITE_TOOLS"]
      .filter((name) => process.env[name] !== undefined && (name !== "ZG_MCP_TOOLSETS" || process.env[name] !== ""))
      .map((name) => ({ type: "plain_text", name, text: process.env[name] })),
  ],
};
const form = new FormData();
form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "metadata.json");
form.append("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");
const upload = await cf(`/accounts/${ACCOUNT}/workers/scripts/${WORKER}`, { method: "PUT", body: form });
if (!upload.ok) {
  console.error("上传脚本失败：", JSON.stringify(upload.data).slice(0, 800));
  process.exit(1);
}
console.log(`✓ 脚本已上传：${WORKER}（${code.length} 字节）`);

const existing = await cf(`/accounts/${ACCOUNT}/workers/domains?zone_id=${ZONE_ID}`);
const already = (existing.data?.result || []).find((d) => d.hostname === HOSTNAME && d.service === WORKER);
let attach = { ok: true, data: { result: already } };
if (!already) {
  attach = await cf(`/accounts/${ACCOUNT}/workers/domains`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ environment: "production", hostname: HOSTNAME, service: WORKER, zone_id: ZONE_ID }),
  });
}
if (!attach.ok) {
  console.error("绑定自定义域名失败：", JSON.stringify(attach.data).slice(0, 800));
  process.exit(1);
}
console.log(`✓ 域名已绑定：https://${HOSTNAME}/mcp → ${WORKER}`);

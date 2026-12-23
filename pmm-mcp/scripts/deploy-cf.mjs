// 部署独立 PMM MCP Server 到 Cloudflare Workers（直连 CF API，不依赖 wrangler）。
// 环境变量：CLOUDFLARE_ACCOUNT_ID、CLOUDFLARE_API_TOKEN（或 CLOUDFLARE_EMAIL + CLOUDFLARE_API_KEY）
// 可选：PMM_WORKER_NAME、PMM_MCP_HOSTNAME、PMM_ZONE_ID/PMM_ZONE_NAME、PMM_URL、
//       PMM_METRICS_UID、PMM_CLICKHOUSE_UID
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist", "worker.js");
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const EMAIL = process.env.CLOUDFLARE_EMAIL;
const KEY = process.env.CLOUDFLARE_API_KEY;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const WORKER = process.env.PMM_WORKER_NAME || "pmm-mcp";
const HOSTNAME = process.env.PMM_MCP_HOSTNAME || "pmm-mcp.chenmilin.xyz";
const ZONE_NAME = process.env.PMM_ZONE_NAME || "chenmilin.xyz";
const PMM_URL = process.env.PMM_URL || "https://sql.chenmilin.xyz";
const METRICS_UID = process.env.PMM_METRICS_UID || "PA58DA793C7250F1B";
const CLICKHOUSE_UID = process.env.PMM_CLICKHOUSE_UID || "PDEE91DDB90597936";
let ZONE_ID = process.env.PMM_ZONE_ID || "";

if (!ACCOUNT) throw new Error("缺少 CLOUDFLARE_ACCOUNT_ID");
if (!fs.existsSync(DIST)) throw new Error("先运行 node scripts/build.mjs 生成 dist/worker.js");
const authHeaders = TOKEN && !KEY ? { Authorization: `Bearer ${TOKEN}` } : { "X-Auth-Email": EMAIL, "X-Auth-Key": KEY };
if (!TOKEN && (!EMAIL || !KEY)) throw new Error("缺少 CLOUDFLARE_API_KEY/CLOUDFLARE_EMAIL 或 CLOUDFLARE_API_TOKEN");

async function cf(url, init = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${url}`, {
    ...init,
    headers: { ...authHeaders, ...(init.headers || {}) },
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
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
  observability: { logs: { enabled: true, invocation_logs: false } },
  bindings: [
    { type: "plain_text", name: "PMM_URL", text: PMM_URL },
    { type: "plain_text", name: "PMM_METRICS_UID", text: METRICS_UID },
    { type: "plain_text", name: "PMM_CLICKHOUSE_UID", text: CLICKHOUSE_UID },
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
const already = (existing.data?.result || []).find(domain => domain.hostname === HOSTNAME && domain.service === WORKER);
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

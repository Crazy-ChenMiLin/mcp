#!/usr/bin/env node
// 检查 MCP 的 7 个精选工具依赖的接口是否仍与 openapi.json 快照一致。
// 由 CI / 部署 workflow 调用；不需要任何依赖。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SPEC_PATH = path.join(ROOT, "openapi.json");

const spec = JSON.parse(fs.readFileSync(SPEC_PATH, "utf8"));

const requirements = [
  { consumer: "MCP", method: "GET", path: "/api/v1/search", queryParams: ["q", "size", "tags", "priceType"] },
  { consumer: "MCP", method: "GET", path: "/api/v1/knowposts/detail/{id}" },
  { consumer: "MCP", method: "GET", path: "/api/v1/geo/posts/{id}.md" },
  { consumer: "MCP", method: "GET", path: "/api/v1/knowposts/feed", queryParams: ["page", "size", "priceType"] },
  { consumer: "MCP", method: "GET", path: "/api/v1/know-posts-bot/feed", queryParams: ["page", "size", "channel"] },
  { consumer: "MCP", method: "GET", path: "/api/v1/know-posts-bot/channels" },
  { consumer: "MCP", method: "GET", path: "/api/v1/geo/llms.txt" },
];

const failures = [];
const fail = (req, message) => failures.push(`[${req.consumer}] ${req.method} ${req.path}：${message}`);

function getOperation(req) {
  const item = spec.paths?.[req.path];
  const op = item?.[req.method.toLowerCase()];
  if (!item || !op) {
    fail(req, "OpenAPI 中找不到该路径/方法");
    return null;
  }
  return { item, op };
}

function checkPathParams(req, item, op) {
  const names = [...req.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  if (names.length === 0) return;
  const params = [...(item.parameters ?? []), ...(op.parameters ?? [])];
  for (const name of names) {
    const p = params.find((x) => x.in === "path" && x.name === name);
    if (!p) fail(req, `缺少路径参数 ${name}`);
    else if (p.required !== true) fail(req, `路径参数 ${name} 不是必填`);
  }
}

function checkQueryParams(req, item, op) {
  if (!req.queryParams?.length) return;
  const params = [...(item.parameters ?? []), ...(op.parameters ?? [])];
  for (const name of req.queryParams) {
    const p = params.find((x) => x.in === "query" && x.name === name);
    if (!p) fail(req, `缺少 query 参数 ${name}`);
  }
}

for (const req of requirements) {
  const found = getOperation(req);
  if (!found) continue;
  checkPathParams(req, found.item, found.op);
  checkQueryParams(req, found.item, found.op);
}

if (failures.length > 0) {
  console.error(`✗ 消费者契约检查失败（${failures.length} 项）：`);
  for (const message of failures) console.error(`  - ${message}`);
  console.error("\n修法：同步更新本仓库的精选工具调用，或确认知光 OpenAPI 改动是否兼容。");
  process.exit(1);
}

console.log(`✓ 消费者契约检查通过：MCP ${requirements.length} 项`);

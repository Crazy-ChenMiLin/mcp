// 从知光 OpenAPI 快照生成独立 MCP Server 的工具目录并打包成单文件 Worker。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = path.resolve(ROOT, "openapi.json");
const SRC = path.join(ROOT, "src", "worker.js");
const OUT_DIR = path.join(ROOT, "dist");
const OUT = path.join(OUT_DIR, "worker.js");

const FRIENDLY = new Set(["search_posts", "get_post", "get_post_markdown", "get_feed", "list_news", "list_news_channels", "get_site_directory"]);
const METHODS = new Set(["get", "post", "put", "patch", "delete"]);
const DROP_KEYS = new Set(["nullable", "readOnly", "writeOnly", "deprecated", "xml", "example", "externalDocs"]);

const spec = JSON.parse(fs.readFileSync(SPEC, "utf8"));
const components = spec.components?.schemas ?? {};

function resolveSchema(schema, seen = new Set(), depth = 0) {
  if (schema == null || typeof schema !== "object") return {};
  if (depth > 6) return {};
  if (Array.isArray(schema)) return schema.map((s) => resolveSchema(s, seen, depth + 1));
  if (schema.$ref) {
    const prefix = "#/components/schemas/";
    if (!schema.$ref.startsWith(prefix)) return {};
    const key = schema.$ref.slice(prefix.length);
    if (seen.has(key)) return {};
    const target = components[key];
    if (!target) return {};
    const next = new Set(seen);
    next.add(key);
    return resolveSchema(target, next, depth + 1);
  }
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (DROP_KEYS.has(k)) continue;
    if (k === "properties" && v && typeof v === "object") {
      out.properties = {};
      for (const [pk, pv] of Object.entries(v)) out.properties[pk] = resolveSchema(pv, seen, depth + 1);
    } else if (["items", "additionalProperties", "not", "allOf", "oneOf", "anyOf"].includes(k)) {
      out[k] = resolveSchema(v, seen, depth + 1);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function isStreaming(op) {
  for (const r of Object.values(op.responses ?? {})) {
    if (r?.content?.["text/event-stream"]) return true;
  }
  return false;
}

function build() {
  const catalog = [];
  const seen = new Set();
  for (const [pathKey, item] of Object.entries(spec.paths ?? {})) {
    if (pathKey === "/api/v1/mcp") continue;
    if (pathKey.startsWith("/api/internal/")) continue;
    for (const [methodLower, op] of Object.entries(item ?? {})) {
      if (!METHODS.has(methodLower) || isStreaming(op)) continue;
      const name = op.operationId;
      if (!name || seen.has(name) || FRIENDLY.has(name)) continue;
      const pathParams = [];
      const requiredQuery = [];
      const pathProps = {};
      const queryProps = {};
      for (const param of op.parameters ?? []) {
        if (!param.name) continue;
        const schema = resolveSchema(param.schema);
        if (param.description && typeof schema === "object" && !schema.description) schema.description = param.description;
        if (param.in === "path") { pathParams.push(param.name); pathProps[param.name] = schema; }
        else if (param.in === "query") { if (param.required) requiredQuery.push(param.name); queryProps[param.name] = schema; }
      }
      let bodySchema = null;
      let bodyRequired = false;
      let isNonJsonBody = false;
      const requestBody = op.requestBody;
      if (requestBody && typeof requestBody === "object") {
        const jsonSchema = requestBody?.content?.["application/json"]?.schema;
        if (jsonSchema) { bodySchema = resolveSchema(jsonSchema); bodyRequired = Boolean(requestBody.required); }
        else if (requestBody.content && Object.keys(requestBody.content).length > 0) isNonJsonBody = true;
      }
      const properties = {};
      const required = [];
      if (pathParams.length > 0) {
        properties.path = { type: "object", description: "路径参数", properties: pathProps, required: pathParams };
        required.push("path");
      }
      if (Object.keys(queryProps).length > 0) {
        properties.query = { type: "object", description: "查询参数", properties: queryProps };
        if (requiredQuery.length > 0) properties.query.required = requiredQuery;
      }
      if (bodySchema) { properties.body = bodySchema; if (bodyRequired) required.push("body"); }
      properties.accessToken = { type: "string", description: "可选；Bearer 访问令牌，覆盖 MCP 连接上的 Authorization 头（先调 login 或 token/refresh 获取）" };
      const inputSchema = { type: "object", properties };
      if (required.length > 0) inputSchema.required = required;
      const tag = op.tags?.[0] ?? "";
      const summary = op.summary ?? "";
      const description = op.description ?? "";
      let desc = "";
      if (tag) desc += `[${tag}] `;
      if (summary) desc += summary;
      if (description) desc += (summary ? " — " : "") + description;
      desc += ` （${methodLower.toUpperCase()} ${pathKey}`;
      if (isNonJsonBody) desc += "；非 JSON 请求体，本工具不支持提交";
      desc += "）";
      catalog.push({ name, description: desc, inputSchema, method: methodLower.toUpperCase(), pathTemplate: pathKey, pathParams });
      seen.add(name);
    }
  }
  return catalog;
}

const catalog = build();
fs.mkdirSync(OUT_DIR, { recursive: true });
const src = fs.readFileSync(SRC, "utf8");
const marker = "/*__CATALOG__*/ []";
if (!src.includes(marker)) throw new Error("worker.js 缺少 CATALOG 占位符");
fs.writeFileSync(OUT, src.replace(marker, JSON.stringify(catalog)));
console.log(`built ${path.relative(ROOT, OUT)}: friendly=${FRIENDLY.size} generic=${catalog.length} total=${FRIENDLY.size + catalog.length}`);

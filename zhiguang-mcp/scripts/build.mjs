// 从显式工具策略和 OpenAPI 快照生成工具目录，并打包为单文件 Worker。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DISCOVERY_TOOL_ROUTES, GENERIC_TOOL_POLICY } from "./tool-policy.mjs";
import { validateToolSchema } from "../src/validate.js";
import { build as bundle } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const spec = JSON.parse(read("openapi.json"));
const isOpenAPI30 = /^3\.0\./.test(spec.openapi ?? "");
const DROP_SCHEMA_KEYS = new Set(["readOnly", "writeOnly", "deprecated", "xml", "externalDocs"]);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const owns = (obj, key) => Object.hasOwn(obj ?? {}, key);

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function resolveSchema(schema, seen = new Set()) {
  if (typeof schema === "boolean") return schema;
  check(isObject(schema), "缺少或不支持的 JSON Schema");
  if (owns(schema, "$ref")) {
    const { $ref } = schema;
    check(typeof $ref === "string" && /^#\/components\/schemas\/(?:[^/~]|~[01])+$/.test($ref), `不支持的 Schema 引用：${$ref}`);
    check(Object.keys(schema).length === 1, `带有同级字段的 Schema 引用需人工审查：${$ref}`);
    const key = $ref.slice("#/components/schemas/".length).replace(/~1/g, "/").replace(/~0/g, "~");
    check(owns(spec.components?.schemas, key) && !seen.has(key), `缺失或循环的 Schema 引用：${$ref}`);
    return resolveSchema(spec.components.schemas[key], new Set([...seen, key]));
  }
  const out = Object.create(null);
  for (const [key, value] of Object.entries(schema)) {
    if (DROP_SCHEMA_KEYS.has(key) || key === "nullable" || key === "example") continue;
    if (key === "properties") {
      check(isObject(value), "Schema properties 必须是对象");
      out.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => {
        check(name !== "__proto__", "不支持 __proto__ Schema 属性");
        return [name, resolveSchema(child, seen)];
      }));
    } else if (["items", "additionalProperties", "not"].includes(key)) {
      out[key] = resolveSchema(value, seen);
    } else if (["allOf", "oneOf", "anyOf"].includes(key)) {
      check(Array.isArray(value), `Schema ${key} 必须是数组`);
      out[key] = value.map((child) => resolveSchema(child, seen));
    } else if (key === "exclusiveMinimum" || key === "exclusiveMaximum") {
      if (!isOpenAPI30) out[key] = value;
      else check(typeof value === "boolean", `OpenAPI 3.0 ${key} 必须是布尔值`);
    } else {
      out[key] = value;
    }
  }
  // Fixed request DTOs are closed by default; preserve explicit dictionary or boolean schemas.
  if (owns(out, "properties") && !owns(out, "additionalProperties")) out.additionalProperties = false;
  if (owns(schema, "example") && !owns(out, "examples")) out.examples = [schema.example];
  if (isOpenAPI30) {
    for (const [exclusive, inclusive] of [["exclusiveMinimum", "minimum"], ["exclusiveMaximum", "maximum"]]) {
      if (schema[exclusive] === true) {
        check(typeof schema[inclusive] === "number", `Schema 缺少 ${inclusive}`);
        out[exclusive] = out[inclusive];
        delete out[inclusive];
      }
    }
  }
  if (owns(schema, "nullable")) {
    check(isOpenAPI30 && typeof schema.nullable === "boolean", "不支持的 nullable 声明");
    if (schema.nullable && owns(out, "type")) out.type = [out.type, "null"];
  }
  return out;
}

const RESERVED_SEGMENT = /\/(?:admin|auth|callback|debug|internal|mcp|oauth|qa|rag|webhooks?)(?=\/|$)/i;
const API_ROUTE = /^\/api\/v1(?:\/(?:[a-z0-9._-]+|\{[a-zA-Z][a-zA-Z0-9_]*\}))+$/;

function validateRoute({ method, path: route, operationId }) {
  check(["GET", "POST", "PATCH", "PUT"].includes(method), `禁止的工具方法：${method} ${route}`);
  check(API_ROUTE.test(route) && !RESERVED_SEGMENT.test(route) && !/(?:^|\/)\.{1,2}(?=\/|$)/.test(route),
    `禁止的工具路径：${method} ${route}`);
  check(/^[a-zA-Z][a-zA-Z0-9_]*$/.test(operationId), `无效的 operationId：${operationId}`);
}

function closedObject(properties, required = [], description) {
  return {
    type: "object",
    ...(description ? { description } : {}),
    properties,
    additionalProperties: false,
    ...(required.length > 0 ? { required } : {}),
  };
}

function compileTool(entry) {
  validateRoute(entry);
  const { method, path: pathTemplate, operationId: name, access, toolset } = entry;
  const label = `${method} ${pathTemplate} (${name})`;
  const item = spec.paths?.[pathTemplate];
  const op = item?.[method.toLowerCase()];
  check(isObject(op) && op.operationId === name, `${label}：OpenAPI 方法、路径或 operationId 不匹配`);
  check(!Object.values(op.responses ?? {}).some((response) => response?.content?.["text/event-stream"] || response?.$ref),
    `${label}：流式或间接响应类型需人工审查`);

  const readOnlyHint = method === "GET";
  check((readOnlyHint && ((access === "public" && toolset === "community") || (access === "authenticated" && toolset === "account"))) ||
    (!readOnlyHint && access === "authenticated" && toolset === "contributions" && typeof entry.idempotent === "boolean"),
    `${label}：无效的访问策略`);
  const annotations = { readOnlyHint, destructiveHint: false, idempotentHint: readOnlyHint || entry.idempotent, openWorldHint: true };
  const pathProps = Object.create(null);
  const queryProps = Object.create(null);
  const requiredQuery = [];
  const properties = {};
  const required = [];
  const pathParams = [...pathTemplate.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
  const params = new Map();
  for (const level of [item.parameters, op.parameters]) {
    if (level === undefined) continue;
    check(Array.isArray(level), `${label}：parameters 必须是数组`);
    const local = new Set();
    for (const param of level) {
      check(isObject(param) && ["path", "query"].includes(param.in) && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(param.name ?? "") &&
        !["authorization", "accesstoken"].includes(param.name.toLowerCase()), `${label}：不支持的参数`);
      const key = `${param.in}:${param.name}`;
      check(!local.has(key), `${label}：重复参数 ${key}`);
      local.add(key);
      params.set(key, param);
    }
  }
  for (const param of params.values()) {
    const { name: paramName, in: where } = param;
    check(param.style === undefined || param.style === (where === "path" ? "simple" : "form"), `${label}：不支持的参数序列化 ${paramName}`);
    check(owns(param, "schema"), `${label}：缺少 ${where}.${paramName} Schema`);
    const schema = resolveSchema(param.schema);
    check(isObject(schema) && ["string", "integer", "number", "boolean"].includes(schema.type),
      `${label}：${where}.${paramName} 仅支持标量参数`);
    if (param.description && !schema.description) schema.description = param.description;
    if (where === "path") {
      check(pathParams.includes(paramName) && param.required === true, `${label}：无效的路径参数 ${paramName}`);
      pathProps[paramName] = schema;
    } else {
      queryProps[paramName] = schema;
      if (param.required) requiredQuery.push(paramName);
    }
  }
  for (const paramName of pathParams) check(owns(pathProps, paramName), `${label}：缺少路径参数 ${paramName}`);
  if (pathParams.length > 0) {
    properties.path = closedObject(pathProps, pathParams, "路径参数");
    required.push("path");
  }
  check(sameKeys(Object.keys(queryProps), entry.query ?? []) && sameKeys(requiredQuery, entry.requiredQuery ?? []),
    `${label}：查询参数与策略不符`);
  if (Object.keys(queryProps).length > 0) {
    properties.query = closedObject(queryProps, requiredQuery, "查询参数");
    if (requiredQuery.length > 0) required.push("query");
  }
  check(owns(op, "requestBody") === (entry.body !== undefined), `${label}：请求体与策略不符`);
  if (entry.body !== undefined) {
    const requestBody = op.requestBody;
    const jsonBody = requestBody?.content?.["application/json"];
    check(owns(jsonBody, "schema") && requestBody.required === true, `${label}：缺少必填 JSON 请求体 Schema`);
    const schema = resolveSchema(jsonBody.schema);
    check(schema.type === "object" && schema.additionalProperties === false, `${label}：请求体必须是严格 JSON 对象`);
    check(sameKeys(Object.keys(schema.properties ?? {}), entry.body) && sameKeys(schema.required ?? [], entry.body),
      `${label}：请求体字段与策略不符`);
    properties.body = schema;
    required.push("body");
  }
  const description = `${op.summary ?? name}${op.description ? ` — ${op.description}` : ""} （${method} ${pathTemplate}）`;
  const inputSchema = closedObject(properties, required);
  return { name, description, inputSchema, method, pathTemplate, pathParams, toolset, access, annotations };
}

function replaceMarker(source, marker, replacement) {
  check(source.split(marker).length === 2, `Worker 需要且只能包含一个占位符 ${marker}`);
  return source.replace(marker, () => replacement);
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

function assertUnique(keys, label) {
  check(new Set(keys).size === keys.length, `重复的 ${label}`);
}

function sameKeys(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && expected.every((name) => actual.includes(name));
}

const argv = process.argv.slice(2);
check(argv.length === 0 || (argv.length === 1 && argv[0] === "--check"), "用法: node scripts/build.mjs [--check]");
const checkOnly = argv.length > 0;
const generic = GENERIC_TOOL_POLICY.map(compileTool);
assertUnique(generic.map((tool) => tool.name), "工具名");
assertUnique(generic.map((tool) => `${tool.method} ${tool.pathTemplate}`), "工具路由");
const catalogSource = replaceMarker(read("src/catalog.js"), "/*__CATALOG__*/ []", JSON.stringify(generic));
const { outputFiles: [artifact] } = await bundle({
  absWorkingDir: ROOT,
  entryPoints: ["src/worker.js"],
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  write: false,
  plugins: [{
    name: "generated-tool-catalog",
    setup(build) {
      build.onLoad({ filter: /[/\\]src[/\\]catalog\.js$/ }, () => ({
        contents: catalogSource, resolveDir: path.join(ROOT, "src"), loader: "js",
      }));
    },
  }],
});
const worker = artifact.text;

// The actual bundled Worker is the source of truth for the seven hand-written descriptors.
const { TOOL_CATALOG } = await import(`data:text/javascript;base64,${Buffer.from(worker).toString("base64")}`);
check(Array.isArray(TOOL_CATALOG), "Worker 缺少 TOOL_CATALOG");
assertUnique(TOOL_CATALOG.map((tool) => tool.name), "Worker 工具名");
const friendly = TOOL_CATALOG.filter((tool) => tool.toolset === "discovery");
check(friendly.length === Object.keys(DISCOVERY_TOOL_ROUTES).length && friendly.every(({ name, access, annotations }) =>
  owns(DISCOVERY_TOOL_ROUTES, name) && spec.paths?.[DISCOVERY_TOOL_ROUTES[name]]?.get && access === "public" && annotations?.readOnlyHint === true),
"精选工具目录与构建策略不一致");
check(TOOL_CATALOG.length === friendly.length + generic.length && generic.every((tool) => {
  const actual = TOOL_CATALOG.find(({ name }) => name === tool.name);
  return actual && ["description", "inputSchema", "method", "pathTemplate", "toolset", "access", "annotations"].every((key) =>
    JSON.stringify(stable(actual[key])) === JSON.stringify(stable(tool[key])));
}), "通用工具目录与 Worker 不一致");

const tools = TOOL_CATALOG.map(({ name, description, inputSchema, annotations, toolset, access, method, pathTemplate }) => {
  const schemaError = validateToolSchema(inputSchema);
  check(schemaError === null && inputSchema.additionalProperties === false,
    `${name}：输入 Schema 无效或不严格：${schemaError ?? "additionalProperties 必须是 false"}`);
  check(!owns(inputSchema.properties, "accessToken"), `${name}：不允许使用 accessToken 工具参数`);
  return {
    name, toolset, access, annotations,
    defaultEnabled: access === "public" && annotations.readOnlyHint === true,
    method: method ?? "GET", pathTemplate: pathTemplate ?? DISCOVERY_TOOL_ROUTES[name], description, inputSchema,
  };
});

const generatedMd = [
  "<!-- 此文件由 node scripts/build.mjs 生成，请勿手工编辑。 -->",
  "# 知光 MCP 工具目录",
  "",
  "默认仅开启公开只读工具。部署者还可以进一步缩小工具范围；认证工具不会因客户端提供令牌而自动开启。",
  "",
  "| 工具 | 工具组 | 访问 | 操作 | 默认开启 | 上游接口 |",
  "| --- | --- | --- | --- | --- | --- |",
  ...tools.map((tool) => `| \`${tool.name}\` | \`${tool.toolset}\` | ${tool.access === "public" ? "公开" : "认证"} | ${tool.annotations.readOnlyHint ? "只读" : "写入"} | ${tool.defaultEnabled ? "是" : "否"} | \`${tool.method} ${tool.pathTemplate}\` |`),
  "",
].join("\n");
const artifacts = [
  ["generated/tool-catalog.md", generatedMd],
  ["generated/tool-catalog.json", JSON.stringify({ version: 1, tools: tools.map(stable) }, null, 2) + "\n"],
];
if (checkOnly) {
  const stale = artifacts.filter(([file, expected]) => !fs.existsSync(path.join(ROOT, file)) || read(file).replace(/\r\n/g, "\n") !== expected);
  check(stale.length === 0, `工具目录快照缺失或过期：${stale.map(([file]) => file).join(", ")}；运行 node scripts/build.mjs 并审查改动`);
  console.log(`checked tool catalog: ${tools.length} tools`);
} else {
  for (const [file, content] of [...artifacts, ["dist/worker.js", worker]]) {
    const target = path.join(ROOT, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  console.log(`built dist/worker.js: friendly=${friendly.length} generic=${generic.length} total=${tools.length}`);
}

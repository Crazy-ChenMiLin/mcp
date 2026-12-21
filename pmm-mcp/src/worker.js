// PMM 独立只读 MCP Server（Cloudflare Worker）
// - 通过 Grafana 数据源代理访问 PMM 2.x/3.x：Prometheus 指标、ClickHouse Query Analytics（pmm.metrics）
// - Streamable HTTP + JSON-RPC 2.0，单次 POST、无会话
// - 鉴权：透传请求头 Authorization: Bearer <PMM Grafana service account token>，Worker 不保存令牌
// - 只读：20 个查询类工具，不包含静默/标注等写操作

const SERVER_NAME = "pmm-mcp";
const SERVER_VERSION = "1.0.0";
const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const UPSTREAM_TIMEOUT_MS = 25000;

const MAX_ROWS_CAP = 1000;
const MAX_HOURS = 24 * 31;
const MAX_RANGE_POINTS = 3000;
const MAX_SERIES = 50;
const MAX_LIST = 500;
const SERVICE_TYPES = ["mysql", "mongodb", "postgresql", "proxysql", "haproxy"];

const INSTRUCTIONS =
  "PMM 独立只读 MCP Server：查询 PMM 的慢 SQL（Query Analytics）、PromQL 指标、服务状态、告警、静默、仪表盘与标注。" +
  "在 MCP 连接上配置 Authorization: Bearer <PMM Grafana 服务账号令牌>；不提供任何写操作。";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });

const text = (body, status = 200, contentType = "text/plain; charset=utf-8") =>
  new Response(body, { status, headers: { "Content-Type": contentType, ...CORS } });

const toolResult = (value, isError) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  isError,
});

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } });

class PmmError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "PmmError";
    this.status = status;
  }
}

function getConfig(env) {
  const base = String(env?.PMM_URL || "https://sql.chenmilin.xyz").replace(/\/+$/, "");
  return {
    base,
    metricsUid: String(env?.PMM_METRICS_UID || "PA58DA793C7250F1B"),
    clickhouseUid: String(env?.PMM_CLICKHOUSE_UID || "PDEE91DDB90597936"),
  };
}

function readBearer(request) {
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

async function pmmFetch(cfg, token, method, path, { query, body } = {}) {
  const url = buildUrl(cfg.base, path, query);
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(url.toString(), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new PmmError(`PMM 返回 HTTP ${response.status}（${path}）：${raw.slice(0, 300)}`, response.status);
    }
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new PmmError(`PMM 返回非 JSON（${path}）：${raw.slice(0, 200)}`);
    }
  } catch (error) {
    if (error instanceof PmmError) throw error;
    if (error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw new PmmError(`PMM 请求超时（${Math.round(UPSTREAM_TIMEOUT_MS / 1000)}s）`);
    }
    throw new PmmError(`PMM 请求失败：${error?.message || String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function prom(cfg, token, path, params) {
  const data = await pmmFetch(cfg, token, "GET", `/graph/api/datasources/proxy/uid/${cfg.metricsUid}/api/v1${path}`, {
    query: params,
  });
  if (data?.status && data.status !== "success") {
    throw new PmmError(`Prometheus 查询失败：${data.error || data.status}`);
  }
  return data?.data;
}

async function runSql(cfg, token, sql, maxRows = 200) {
  const limit = checkLimit(maxRows);
  const response = await pmmFetch(cfg, token, "POST", "/graph/api/ds/query", {
    body: {
      queries: [{ refId: "A", datasource: { uid: cfg.clickhouseUid }, rawSql: sql, format: 1 }],
    },
  });
  const result = response?.results?.A;
  if (!result) throw new PmmError("ClickHouse 查询无结果");
  if (result.error) throw new PmmError(`ClickHouse 查询失败：${result.error}`);
  const frames = result.frames || [];
  if (!frames.length) return { rows: [], row_count: 0, truncated: false };
  const frame = frames[0];
  const columns = (frame?.schema?.fields || []).map(field => field.name);
  const values = frame?.data?.values || [];
  const rowCount = values.length ? values[0].length : 0;
  const rows = [];
  for (let i = 0; i < rowCount; i += 1) {
    const row = {};
    for (let j = 0; j < columns.length; j += 1) {
      row[columns[j]] = values[j]?.[i] ?? null;
    }
    rows.push(row);
  }
  return { rows: rows.slice(0, limit), row_count: rows.length, truncated: rows.length > limit };
}

// ---------- Validation helpers ----------

const LABEL_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const STRING_LITERAL_RE = /'(?:[^'\\]|\\.|'')*'/g;
const FORBIDDEN_SQL_RE =
  /\b(into|outfile|settings|format|attach|detach|create|drop|alter|insert|update|delete|truncate|rename|optimize|grant|revoke|kill|system|set|use|show|describe|explain|information_schema)\b|\b(url|urlcluster|file|s3|s3cluster|gcs|azureblobstorage|hdfs|remote|remotesecure|cluster|clusterallreplicas|mysql|postgresql|mongodb|jdbc|odbc|sqlite|redis|input|executable|dictget\w*|dictionary|merge|numbers|zeros|generaterandom|values)\s*\(/i;

function checkLabel(label) {
  if (typeof label !== "string" || !LABEL_RE.test(label)) {
    throw new PmmError("Invalid label name: use letters, digits and underscores only.");
  }
  return label;
}

function checkServiceType(serviceType) {
  if (serviceType === undefined || serviceType === null || serviceType === "") return undefined;
  if (!SERVICE_TYPES.includes(String(serviceType))) {
    throw new PmmError(`service_type must be one of: ${SERVICE_TYPES.join(", ")}`);
  }
  return String(serviceType);
}

function checkHours(hours) {
  const value = Number(hours);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_HOURS) {
    throw new PmmError(`hours must be greater than 0 and at most ${MAX_HOURS}.`);
  }
  return value;
}

function checkLimit(limit, cap = MAX_ROWS_CAP) {
  const value = Number(limit);
  if (!Number.isFinite(value)) throw new PmmError("limit must be a number.");
  return Math.max(1, Math.min(Math.trunc(value), cap));
}

function validateSelect(sql) {
  if (typeof sql !== "string") throw new PmmError("sql must be a string.");
  const stripped = sql.trim().replace(/;+$/, "").trim();
  if (!/^(SELECT|WITH)\b/i.test(stripped)) {
    throw new PmmError("Only a single SELECT/WITH query is allowed.");
  }
  if (stripped.includes("`") || stripped.includes('"')) {
    throw new PmmError("Quoted identifiers are not allowed.");
  }
  const bare = stripped.replace(STRING_LITERAL_RE, "0");
  if (bare.includes(";")) throw new PmmError("Multiple statements are not allowed.");
  if (bare.includes("--") || bare.includes("/*") || bare.includes("#")) {
    throw new PmmError("SQL comments are not allowed.");
  }
  if (bare.includes("'")) throw new PmmError("Unterminated string literal.");
  const match = FORBIDDEN_SQL_RE.exec(bare);
  if (match) {
    throw new PmmError(`Keyword or function not allowed in read-only QAN queries: ${match[0].trim()}`);
  }
  return stripped;
}

const STEP_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/;
const STEP_UNITS = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400 };

function stepSeconds(step) {
  const match = String(step ?? "").trim().match(STEP_RE);
  if (!match || Number(match[1]) <= 0) {
    throw new PmmError("step must look like 30s, 5m, 1h or a number of seconds.");
  }
  return Number(match[1]) * (match[2] ? STEP_UNITS[match[2]] : 1);
}

function toEpoch(ts) {
  const raw = String(ts ?? "").trim();
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  let value = raw;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(value) && !/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(value)) {
    value = value.replace(" ", "T") + "Z";
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new PmmError(`Invalid timestamp ${raw}: use RFC3339 or a unix timestamp.`);
  }
  return ms / 1000;
}

function checkRange(start, end, step) {
  const span = toEpoch(end) - toEpoch(start);
  if (span <= 0) throw new PmmError("end must be after start.");
  if (span / stepSeconds(step) > MAX_RANGE_POINTS) {
    throw new PmmError(`Too many points (limit ${MAX_RANGE_POINTS} per series): increase step or shorten the range.`);
  }
}

function capSeries(data) {
  if (data && typeof data === "object" && Array.isArray(data.result) && data.result.length > MAX_SERIES) {
    return {
      ...data,
      result: data.result.slice(0, MAX_SERIES),
      series_total: data.result.length,
      truncated: true,
    };
  }
  return data;
}

function sqlQuote(value) {
  return `'${String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function windowClause(hours, end) {
  const to = end ? `parseDateTimeBestEffort(${sqlQuote(end)})` : "now()";
  return `period_start >= ${to} - INTERVAL ${Math.trunc(hours * 3600)} SECOND AND period_start < ${to}`;
}

function collectPanelQueries(panels = [], row = "") {
  const out = [];
  for (const panel of panels) {
    out.push(...collectPanelQueries(panel.panels || [], panel.title || ""));
    const exprs = (panel.targets || [])
      .map(target => target.expr || target.rawSql)
      .filter(Boolean);
    if (exprs.length) {
      const datasource = panel.datasource;
      out.push({
        panel: panel.title,
        row,
        type: panel.type,
        datasource:
          datasource && typeof datasource === "object" ? datasource.type : datasource,
        queries: exprs,
      });
    }
  }
  return out;
}

const ORDER = {
  load: "sum(m_query_time_sum)",
  count: "num_queries",
  avg_time: "sum(m_query_time_sum) / greatest(sum(m_query_time_cnt), 1)",
  rows_examined: "sum(m_rows_examined_sum)",
  max_time: "max(m_query_time_max)",
  errors: "sum(num_queries_with_errors)",
};

// ---------- Tool handlers ----------

const ALERTMANAGER = "/graph/api/alertmanager/grafana/api/v2";

function hasPermission(perms, key) {
  if (Array.isArray(perms)) return perms.includes(key);
  return Boolean(perms && typeof perms === "object" && Object.prototype.hasOwnProperty.call(perms, key));
}

function requireStringArg(args, key) {
  if (typeof args[key] !== "string" || !args[key].trim()) {
    throw new PmmError(`参数 ${key} 必须是非空字符串`);
  }
  return args[key];
}

const toolDefinitions = [
  {
    name: "pmm_promql",
    description:
      "Run an instant PromQL query against the PMM metrics store (VictoriaMetrics). Common labels: service_name, service_type (mysql|mongodb|postgresql), node_name, environment. Examples: rate(mysql_global_status_questions{service_name=\"db01-mysql\"}[5m]), mysql_global_status_threads_running. time: RFC3339 or unix timestamp (default: now).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "PromQL 查询语句" },
        time: { type: "string", nullable: true, description: "RFC3339 或 Unix 时间戳，默认 now" },
      },
      required: ["query"],
    },
    async handler(args, ctx) {
      const data = await prom(ctx.cfg, ctx.token, "/query", {
        query: requireStringArg(args, "query"),
        time: args.time ?? undefined,
      });
      return capSeries(data);
    },
  },
  {
    name: "pmm_promql_range",
    description:
      "Run a PromQL range query against the PMM metrics store. start/end accept RFC3339 or unix timestamps; step defaults to 60s. At most 3000 points per series and 50 series are returned.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "PromQL 查询语句" },
        start: { type: "string", description: "开始时间（RFC3339 或 Unix 时间戳）" },
        end: { type: "string", description: "结束时间（RFC3339 或 Unix 时间戳）" },
        step: { type: "string", description: "步长，如 60s / 5m / 1h，默认 60s" },
      },
      required: ["query", "start", "end"],
    },
    async handler(args, ctx) {
      const step = args.step ?? "60s";
      checkRange(args.start, args.end, step);
      const data = await prom(ctx.cfg, ctx.token, "/query_range", {
        query: requireStringArg(args, "query"),
        start: args.start,
        end: args.end,
        step,
      });
      return capSeries(data);
    },
  },
  {
    name: "pmm_label_values",
    description: "List the values of a label (e.g. label=service_name, match='mysql_up').",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Prometheus 标签名" },
        match: { type: "string", nullable: true, description: "可选的 series selector，如 mysql_up" },
      },
      required: ["label"],
    },
    async handler(args, ctx) {
      const label = checkLabel(requireStringArg(args, "label"));
      const values = await prom(ctx.cfg, ctx.token, `/label/${encodeURIComponent(label)}/values`, {
        "match[]": args.match ?? undefined,
      });
      return Array.isArray(values) ? values.slice(0, MAX_LIST) : [];
    },
  },
  {
    name: "pmm_label_names",
    description: "List all label names, optionally only for series matching a selector (e.g. match='mysql_up').",
    inputSchema: {
      type: "object",
      properties: {
        match: { type: "string", nullable: true, description: "可选的 series selector，如 mysql_up" },
      },
    },
    async handler(args, ctx) {
      const names = await prom(ctx.cfg, ctx.token, "/labels", {
        "match[]": args.match ?? undefined,
      });
      return Array.isArray(names) ? names.slice(0, MAX_LIST) : [];
    },
  },
  {
    name: "pmm_metric_names",
    description:
      "Discover metric names. contains: case-insensitive substring (e.g. 'innodb_buffer_pool', 'replication'). Return metrics, total and truncated.",
    inputSchema: {
      type: "object",
      properties: {
        contains: { type: "string", nullable: true, description: "指标名包含的字符串（不区分大小写）" },
        limit: { type: "integer", description: "最多返回数量，默认 100，上限 500" },
      },
    },
    async handler(args, ctx) {
      let names = await prom(ctx.cfg, ctx.token, "/label/__name__/values");
      if (!Array.isArray(names)) names = [];
      if (args.contains) {
        const needle = String(args.contains).toLowerCase();
        names = names.filter(name => String(name).toLowerCase().includes(needle));
      }
      const limit = checkLimit(args.limit ?? 100, MAX_LIST);
      return { metrics: names.slice(0, limit), total: names.length, truncated: names.length > limit };
    },
  },
  {
    name: "pmm_metric_metadata",
    description: "Help text and type (counter/gauge/histogram) of a metric, to write a correct PromQL query.",
    inputSchema: {
      type: "object",
      properties: {
        metric: { type: "string", description: "指标名" },
      },
      required: ["metric"],
    },
    async handler(args, ctx) {
      const metric = requireStringArg(args, "metric");
      checkLabel(metric.replace(/:/g, "_"));
      return prom(ctx.cfg, ctx.token, "/metadata", { metric });
    },
  },
  {
    name: "pmm_list_services",
    description:
      "List monitored services: service_name, service_type, node_name, environment and up status. service_type: mysql | mongodb | postgresql | proxysql | haproxy (default: all).",
    inputSchema: {
      type: "object",
      properties: {
        service_type: {
          type: "string",
          nullable: true,
          enum: ["mysql", "mongodb", "postgresql", "proxysql", "haproxy"],
          description: "可选的服务类型过滤",
        },
      },
    },
    async handler(args, ctx) {
      const serviceType = checkServiceType(args.service_type);
      const selector = serviceType
        ? `service_type="${serviceType}"`
        : `service_type=~"${SERVICE_TYPES.join("|")}"`;
      const data = await prom(ctx.cfg, ctx.token, "/query", {
        query: `max by (service_name, service_type, node_name, environment) (up{${selector}})`,
      });
      const rows = (data?.result || []).map(row => ({
        ...row.metric,
        up: row.value?.[1] === "1",
      }));
      return rows.sort((a, b) => {
        const left = `${a.service_type || ""}:${a.service_name || ""}`;
        const right = `${b.service_type || ""}:${b.service_name || ""}`;
        return left.localeCompare(right);
      });
    },
  },
  {
    name: "pmm_list_alerts",
    description:
      "Currently firing alerts. label_filter: Alertmanager matcher such as 'severity=\"critical\"'. Returns name, state, severity, labels, annotations summary, startsAt and the silencedBy ids.",
    inputSchema: {
      type: "object",
      properties: {
        include_silenced: { type: "boolean", description: "是否包含已静默告警，默认 false" },
        label_filter: { type: "string", nullable: true, description: 'Alertmanager matcher，如 severity="critical"' },
      },
    },
    async handler(args, ctx) {
      const params = {
        active: "true",
        silenced: String(Boolean(args.include_silenced)),
        inhibited: "false",
      };
      if (args.label_filter) params.filter = String(args.label_filter);
      const alerts = await pmmFetch(ctx.cfg, ctx.token, "GET", `${ALERTMANAGER}/alerts`, { query: params });
      const out = (Array.isArray(alerts) ? alerts : []).map(alert => ({
        name: alert.labels?.alertname,
        state: alert.status?.state,
        silencedBy: alert.status?.silencedBy || [],
        labels: alert.labels || {},
        summary: alert.annotations?.summary || alert.annotations?.description,
        startsAt: alert.startsAt,
      }));
      return { alerts: out.slice(0, MAX_LIST), total: out.length, truncated: out.length > MAX_LIST };
    },
  },
  {
    name: "pmm_alert_rules",
    description:
      "Alert rule definitions with their current state (firing | pending | inactive), grouped by folder/group. state: optional filter on the rule state.",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          type: "string",
          nullable: true,
          enum: ["firing", "pending", "inactive"],
          description: "可选的规则状态过滤",
        },
      },
    },
    async handler(args, ctx) {
      const state = args.state ?? null;
      if (state !== null && !["firing", "pending", "inactive"].includes(state)) {
        throw new PmmError("state must be one of: firing, pending, inactive");
      }
      const data = await pmmFetch(ctx.cfg, ctx.token, "GET", "/graph/api/prometheus/grafana/api/v1/rules");
      const rules = [];
      for (const group of data?.data?.groups || []) {
        for (const rule of group.rules || []) {
          if (state && rule.state !== state) continue;
          rules.push({
            name: rule.name,
            group: group.name,
            folder: group.file,
            state: rule.state,
            health: rule.health,
            labels: rule.labels || {},
            query: String(rule.query || "").slice(0, 500),
            lastEvaluation: rule.lastEvaluation,
          });
        }
      }
      return { rules: rules.slice(0, MAX_LIST), total: rules.length, truncated: rules.length > MAX_LIST };
    },
  },
  {
    name: "pmm_list_silences",
    description: "Alert silences (who muted what, until when).",
    inputSchema: {
      type: "object",
      properties: {
        active_only: { type: "boolean", description: "只返回 active 静默，默认 true" },
      },
    },
    async handler(args, ctx) {
      const activeOnly = args.active_only ?? true;
      let silences = await pmmFetch(ctx.cfg, ctx.token, "GET", `${ALERTMANAGER}/silences`);
      if (!Array.isArray(silences)) silences = [];
      if (activeOnly) silences = silences.filter(silence => silence.status?.state === "active");
      return silences.slice(0, MAX_LIST).map(silence => ({
        id: silence.id,
        state: silence.status?.state,
        matchers: silence.matchers,
        createdBy: silence.createdBy,
        comment: silence.comment,
        startsAt: silence.startsAt,
        endsAt: silence.endsAt,
      }));
    },
  },
  {
    name: "pmm_search_dashboards",
    description:
      "Search PMM/Grafana dashboards by title or tag. PMM ships dashboards for every database engine; use the result uid with pmm_dashboard_queries to see the exact PromQL PMM itself uses.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "按标题搜索，默认空字符串" },
        tag: { type: "string", nullable: true, description: "按标签过滤，可选" },
        limit: { type: "integer", description: "最多返回数量，默认 30，上限 100" },
      },
    },
    async handler(args, ctx) {
      const params = {
        query: args.query || undefined,
        tag: args.tag ?? undefined,
        type: "dash-db",
        limit: checkLimit(args.limit ?? 30, 100),
      };
      const rows = await pmmFetch(ctx.cfg, ctx.token, "GET", "/graph/api/search", { query: params });
      return (Array.isArray(rows) ? rows : []).map(row => ({
        uid: row.uid,
        title: row.title,
        folder: row.folderTitle,
        tags: row.tags || [],
        url: row.url,
      }));
    },
  },
  {
    name: "pmm_dashboard_queries",
    description:
      "Panels of a dashboard with their PromQL/SQL queries and template variables. Much smaller than the dashboard JSON, and the quickest way to learn which metrics answer a question.",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "仪表盘 uid" },
      },
      required: ["uid"],
    },
    async handler(args, ctx) {
      const uid = requireStringArg(args, "uid");
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(uid)) throw new PmmError("Invalid dashboard uid.");
      const payload = await pmmFetch(ctx.cfg, ctx.token, "GET", `/graph/api/dashboards/uid/${uid}`);
      const dashboard = payload?.dashboard || {};
      const variables = (dashboard.templating?.list || []).map(variable => ({
        name: variable.name,
        query: typeof variable.query === "string" ? variable.query : null,
      }));
      return {
        title: dashboard.title,
        variables,
        panels: collectPanelQueries(dashboard.panels || []),
      };
    },
  },
  {
    name: "pmm_annotations",
    description:
      "Annotations in a time window (deploys, restarts, maintenance markers set in PMM/Grafana). Use them to correlate a metric or QAN change with something that happened. tags: comma-separated.",
    inputSchema: {
      type: "object",
      properties: {
        hours: { type: "number", description: "回溯小时数，默认 24" },
        end: { type: "string", nullable: true, description: "窗口结束时间（RFC3339 或 Unix 时间戳），默认 now" },
        tags: { type: "string", nullable: true, description: "按标签过滤，逗号分隔，可选" },
        limit: { type: "integer", description: "最多返回数量，默认 50，上限 200" },
      },
    },
    async handler(args, ctx) {
      const hours = checkHours(args.hours ?? 24);
      const to = args.end ? toEpoch(args.end) : Date.now() / 1000;
      const params = {
        from: Math.trunc((to - hours * 3600) * 1000),
        to: Math.trunc(to * 1000),
        limit: checkLimit(args.limit ?? 50, 200),
      };
      if (args.tags) {
        params.tags = String(args.tags).split(",").map(item => item.trim()).filter(Boolean);
      }
      const rows = await pmmFetch(ctx.cfg, ctx.token, "GET", "/graph/api/annotations", { query: params });
      return (Array.isArray(rows) ? rows : []).map(row => ({
        time: row.time,
        text: row.text,
        tags: row.tags || [],
        dashboardUID: row.dashboardUID,
      }));
    },
  },
  {
    name: "pmm_whoami",
    description:
      "Identity and role behind the configured token, plus the server URL. First thing to call when requests fail with 401/403 or when you are unsure what the token is allowed to see.",
    inputSchema: { type: "object", properties: {} },
    async handler(args, ctx) {
      let user;
      try {
        user = await pmmFetch(ctx.cfg, ctx.token, "GET", "/graph/api/user");
      } catch (error) {
        if (error instanceof PmmError && error.status === 404) user = {};
        else throw error;
      }
      if (user?.orgRole) {
        return {
          login: user.login,
          name: user.name,
          role: user.orgRole,
          isGrafanaAdmin: user.isGrafanaAdmin,
          url: ctx.cfg.base,
          write_tools_enabled: false,
        };
      }
      const perms = await pmmFetch(ctx.cfg, ctx.token, "GET", "/graph/api/access-control/user/permissions");
      const role = hasPermission(perms, "org.users:add")
        ? "Admin"
        : hasPermission(perms, "dashboards:create")
          ? "Editor"
          : "Viewer";
      const org = await pmmFetch(ctx.cfg, ctx.token, "GET", "/graph/api/org");
      return {
        org: org?.name,
        role,
        url: ctx.cfg.base,
        write_tools_enabled: false,
        can_write_silences: hasPermission(perms, "alert.instances:create"),
        can_write_annotations: role === "Admin" || role === "Editor",
      };
    },
  },
  {
    name: "pmm_deeplink",
    description:
      "Build a PMM URL to show the user. kind: qan (Query Analytics, optionally for service_name/queryid) | dashboard (needs dashboard_uid). The link opens the last `hours` hours.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["qan", "dashboard"], description: "链接类型" },
        service_name: { type: "string", nullable: true, description: "QAN 服务名，可选" },
        queryid: { type: "string", nullable: true, description: "QAN queryid，可选" },
        dashboard_uid: { type: "string", nullable: true, description: "dashboard 类型必填" },
        hours: { type: "number", description: "时间范围小时数，默认 6" },
      },
      required: ["kind"],
    },
    async handler(args, ctx) {
      const hours = checkHours(args.hours ?? 6);
      const query = new URLSearchParams({ from: `now-${Math.trunc(hours * 60)}m`, to: "now" });
      if (args.kind === "dashboard") {
        if (!args.dashboard_uid || !/^[A-Za-z0-9_-]{1,64}$/.test(args.dashboard_uid)) {
          throw new PmmError("dashboard_uid is required and must be a valid uid.");
        }
        return `${ctx.cfg.base}/graph/d/${args.dashboard_uid}?${query.toString()}`;
      }
      if (args.kind === "qan") {
        if (args.service_name) query.set("var-service_name", String(args.service_name));
        if (args.queryid) query.set("queryid", String(args.queryid));
        return `${ctx.cfg.base}/graph/d/pmm-qan/pmm-query-analytics?${query.toString()}`;
      }
      throw new PmmError("kind must be 'qan' or 'dashboard'.");
    },
  },
  {
    name: "pmm_qan_top_queries",
    description:
      "Query Analytics: heaviest queries (grouped by fingerprint). hours: look-back window; end: window end (e.g. '2026-10-02 11:05:00', UTC; default now). node_name / username / client_host: exact-match filters; contains: case-insensitive text in the fingerprint. order_by: load (total time) | count | avg_time | rows_examined | max_time | errors. Returned fields: queryid, service_name, database, fingerprint, num_queries, total_time_s, avg_ms, max_ms, p99_ms, rows_examined, rows_sent, load.",
    inputSchema: {
      type: "object",
      properties: {
        hours: { type: "number", description: "回溯小时数，默认 1，最大 744" },
        end: { type: "string", nullable: true, description: "窗口结束时间，默认 now" },
        service_name: { type: "string", nullable: true, description: "服务名精确过滤" },
        database: { type: "string", nullable: true, description: "数据库/schema 精确过滤" },
        order_by: {
          type: "string",
          enum: ["load", "count", "avg_time", "rows_examined", "max_time", "errors"],
          description: "排序字段，默认 load（总耗时）",
        },
        limit: { type: "integer", description: "返回条数，默认 15" },
        node_name: { type: "string", nullable: true, description: "节点名精确过滤" },
        username: { type: "string", nullable: true, description: "用户名精确过滤" },
        client_host: { type: "string", nullable: true, description: "客户端主机精确过滤" },
        contains: { type: "string", nullable: true, description: "fingerprint 包含的文本（不区分大小写）" },
      },
    },
    async handler(args, ctx) {
      const orderBy = args.order_by || "load";
      if (!Object.prototype.hasOwnProperty.call(ORDER, orderBy)) {
        throw new PmmError(`order_by must be one of: ${Object.keys(ORDER).join(", ")}`);
      }
      const hours = checkHours(args.hours ?? 1);
      const where = [windowClause(hours, args.end)];
      if (args.service_name) where.push(`service_name = ${sqlQuote(args.service_name)}`);
      if (args.database) {
        where.push(`(database = ${sqlQuote(args.database)} OR schema = ${sqlQuote(args.database)})`);
      }
      for (const key of ["node_name", "username", "client_host"]) {
        if (args[key]) where.push(`${key} = ${sqlQuote(args[key])}`);
      }
      if (args.contains) where.push(`positionCaseInsensitive(fingerprint, ${sqlQuote(args.contains)}) > 0`);
      const sql = `
SELECT queryid, service_name, any(if(schema != '', schema, database)) AS database,
       substring(any(fingerprint), 1, 400) AS fingerprint,
       sum(num_queries) AS num_queries,
       round(sum(m_query_time_sum), 2) AS total_time_s,
       round(1000 * sum(m_query_time_sum) / greatest(sum(m_query_time_cnt), 1), 2) AS avg_ms,
       round(1000 * max(m_query_time_max), 1) AS max_ms,
       round(1000 * max(m_query_time_p99), 1) AS p99_ms,
       sum(m_rows_examined_sum) AS rows_examined, sum(m_rows_sent_sum) AS rows_sent,
       sum(num_queries_with_errors) AS errors,
       round(sum(m_query_time_sum) / ${hours * 3600}, 3) AS load
FROM (SELECT * FROM pmm.metrics WHERE ${where.join(" AND ")})
GROUP BY queryid, service_name ORDER BY ${ORDER[orderBy]} DESC LIMIT ${checkLimit(args.limit ?? 15)}`;
      return runSql(ctx.cfg, ctx.token, sql);
    },
  },
  {
    name: "pmm_qan_by_service",
    description:
      "QAN: total load per service (which database spends the most time on queries). service_type: mysql | mongodb | postgresql.",
    inputSchema: {
      type: "object",
      properties: {
        hours: { type: "number", description: "回溯小时数，默认 1" },
        end: { type: "string", nullable: true, description: "窗口结束时间，默认 now" },
        service_type: { type: "string", nullable: true, description: "可选服务类型过滤" },
      },
    },
    async handler(args, ctx) {
      const hours = checkHours(args.hours ?? 1);
      const serviceType = checkServiceType(args.service_type);
      const where = [windowClause(hours, args.end)];
      if (serviceType) where.push(`service_type = ${sqlQuote(serviceType)}`);
      const sql = `
SELECT service_name, any(service_type) AS service_type, any(node_name) AS node_name,
       sum(num_queries) AS num_queries, round(sum(m_query_time_sum), 1) AS total_time_s,
       round(sum(m_query_time_sum) / ${hours * 3600}, 3) AS load, uniqExact(queryid) AS distinct_queries
FROM (SELECT * FROM pmm.metrics WHERE ${where.join(" AND ")})
GROUP BY service_name ORDER BY total_time_s DESC`;
      return runSql(ctx.cfg, ctx.token, sql);
    },
  },
  {
    name: "pmm_qan_query_detail",
    description:
      "For a single queryid: a real query example, tables, and the distribution over time (buckets of bucket_minutes). Use it to see when a query started misbehaving. queryid and service_name come from pmm_qan_top_queries; if service_name is omitted they are aggregated together.",
    inputSchema: {
      type: "object",
      properties: {
        queryid: { type: "string", description: "查询指纹 queryid" },
        service_name: { type: "string", nullable: true, description: "服务名，可选" },
        hours: { type: "number", description: "回溯小时数，默认 6" },
        end: { type: "string", nullable: true, description: "窗口结束时间，默认 now" },
        bucket_minutes: { type: "integer", description: "时间分桶分钟数，默认 10" },
      },
      required: ["queryid"],
    },
    async handler(args, ctx) {
      const queryid = requireStringArg(args, "queryid");
      const hours = checkHours(args.hours ?? 6);
      const bucket = Math.max(1, Math.min(Math.trunc(Number(args.bucket_minutes) || 10), 1440));
      let where = windowClause(hours, args.end);
      if (args.service_name) where += ` AND service_name = ${sqlQuote(args.service_name)}`;
      const metaSql = `
SELECT groupUniqArray(10)(service_name) AS services, any(fingerprint) AS fingerprint,
       argMax(example, m_query_time_max) AS slowest_example, any(tables) AS tables,
       groupUniqArray(10)(username) AS users, groupUniqArray(10)(client_host) AS client_hosts
FROM pmm.metrics WHERE queryid = ${sqlQuote(queryid)} AND ${where}`;
      const seriesSql = `
SELECT toStartOfInterval(period_start, INTERVAL ${bucket} MINUTE) AS t,
       sum(num_queries) AS num_queries, round(sum(m_query_time_sum), 2) AS total_time_s,
       round(1000 * max(m_query_time_max), 1) AS max_ms, sum(m_rows_examined_sum) AS rows_examined
FROM pmm.metrics WHERE queryid = ${sqlQuote(queryid)} AND ${where}
GROUP BY t ORDER BY t`;
      const meta = await runSql(ctx.cfg, ctx.token, metaSql);
      const timeline = await runSql(ctx.cfg, ctx.token, seriesSql, 500);
      return { meta: meta.rows[0] || null, timeline: timeline.rows };
    },
  },
  {
    name: "pmm_qan_sql",
    description:
      "Free-form SELECT against the QAN ClickHouse (read-only). Table: pmm.metrics, 1-minute period_start slices. Important columns: queryid, service_name, service_type, database, schema, username, client_host, node_name, period_start, fingerprint, example, num_queries, num_queries_with_errors, m_query_time_{sum,cnt,max,p99}, m_lock_time_sum, m_rows_examined_sum, m_rows_sent_sum, m_rows_affected_sum, m_no_index_used_sum, m_full_scan_sum, m_tmp_disk_tables_sum, m_docs_scanned_sum (mongo), m_shared_blks_read_sum (pg), tables. Always filter on period_start; the table is large. Only a single plain SELECT/WITH is accepted: no comments, quoted identifiers, SETTINGS/FORMAT/INTO, table functions or system tables.",
    inputSchema: {
      type: "object",
      properties: {
        sql: { type: "string", description: "单条只读 SELECT/WITH 查询，表为 pmm.metrics" },
        max_rows: { type: "integer", description: "最多返回行数，默认 200，上限 1000" },
      },
      required: ["sql"],
    },
    async handler(args, ctx) {
      const sql = validateSelect(requireStringArg(args, "sql"));
      return runSql(ctx.cfg, ctx.token, sql, args.max_rows ?? 200);
    },
  },
  {
    name: "pmm_qan_schema",
    description:
      "Columns and types of pmm.metrics as the connected PMM actually has them, so pmm_qan_sql queries can be written without guessing column names (they differ between PMM versions).",
    inputSchema: { type: "object", properties: {} },
    async handler(args, ctx) {
      return runSql(
        ctx.cfg,
        ctx.token,
        "SELECT name, type FROM system.columns WHERE database = 'pmm' AND table = 'metrics' ORDER BY position",
        MAX_ROWS_CAP
      );
    },
  },
];

const TOOL_MAP = new Map(toolDefinitions.map(tool => [tool.name, tool]));

async function executeTool(name, args, ctx) {
  const tool = TOOL_MAP.get(name);
  if (!tool) return toolResult(`未知工具：${name}`, true);
  if (!ctx.token) {
    return toolResult("缺少 Authorization: Bearer <PMM Grafana service account token>", true);
  }
  try {
    const value = await tool.handler(args || {}, ctx);
    return toolResult(value, false);
  } catch (error) {
    return toolResult(`工具执行失败：${error?.message || String(error)}`, true);
  }
}

function handleRpc(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return rpcError(null, -32600, "Invalid Request");
  }
  const { id, method } = msg;
  if (typeof method !== "string" || !method) {
    return id === undefined ? null : rpcError(id, -32600, "Invalid Request: method required");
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
    return rpcResult(id, {
      tools: toolDefinitions.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    });
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}

export default {
  async fetch(request, env) {
    const cfg = getConfig(env);
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      const payload = { ok: true, service: SERVER_NAME, version: SERVER_VERSION, tools: toolDefinitions.length };
      return text(JSON.stringify(payload), 200, "application/json; charset=utf-8");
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
    const token = readBearer(request);
    const ctx = { cfg, token };
    const messages = Array.isArray(payload) ? payload : [payload];
    const responses = [];
    const hasId = msg => msg !== null && typeof msg === "object" && Object.prototype.hasOwnProperty.call(msg, "id");

    for (const msg of messages) {
      const id = msg && typeof msg === "object" ? msg.id : undefined;
      const notify = msg !== null && typeof msg === "object" && !Array.isArray(msg) && !hasId(msg);
      const method = msg && typeof msg === "object" ? msg.method : undefined;
      const params = msg && msg.params && typeof msg.params === "object" ? msg.params : {};

      if (method === "tools/call") {
        const name = String(params.name || "");
        const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const result = await executeTool(name, args, ctx);
        if (!notify) responses.push(rpcResult(id, result));
        continue;
      }

      const out = handleRpc(msg);
      if (out !== null && !notify) responses.push(out);
    }

    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: CORS });
    }
    return Array.isArray(payload) ? json(responses) : json(responses[0]);
  },
};

export { toolDefinitions, validateSelect };

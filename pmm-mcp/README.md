# PMM MCP Server（Cloudflare Worker）

独立只读 MCP Server：把 PMM 的慢 SQL（Query Analytics）、PromQL 指标、服务状态、告警、静默与仪表盘查询暴露给 AI 客户端。

- 部署地址：`https://pmm-mcp.chenmilin.xyz/mcp`（健康检查 `GET /health`）
- 传输：Streamable HTTP + JSON-RPC 2.0，单次 `POST /mcp`，无状态、无会话
- 上游：PMM 2.x/3.x 的 Grafana 数据源代理（Prometheus / ClickHouse QAN `pmm.metrics`）
- 鉴权：客户端在 MCP 连接头携带 `Authorization: Bearer <PMM Grafana service account token>`；Worker 仅向配置的 PMM 请求透传令牌，不存储令牌，也不跟随上游重定向。`PMM_URL` 必须直接指向 PMM。
- 20 个查询工具，不含静默/标注等写工具。固定查询工具声明 `readOnlyHint: true`；自由输入 SQL 的 `pmm_qan_sql` 不声明该提示。该提示仅供客户端参考，不是权限保证。
- 站点目录已登记在 `/mcp`（数据源 `zhiguang_fe/src/data/mcpServices.ts`）：页面读取 `/health` 的 `ok`、`service`、`tools`，按 `service === "pmm-mcp"` 与 `tools === 20` 判在线，与部署冒烟断言一致

## 目录

- `src/worker.js` / `src/tools.js`：HTTP/JSON-RPC 入口与 20 个查询工具（无第三方运行时依赖）
- `src/upstream.js` / `src/guardrails.js`：PMM 请求、大小限制、脱敏错误及审计
- `scripts/build.mjs`：使用 esbuild 打包为单文件 `dist/worker.js`
- `scripts/deploy-cf.mjs`：直连 Cloudflare API 上传脚本并绑定自定义域名
- `test/worker.test.mjs`：离线 `fetch` 桩，验证工具路由、鉴权、SQL 校验与结果裁剪

## 本地验证

```bash
cd pmm-mcp
npm ci
npm test
```

## 部署

GitHub Actions 工作流 `.github/workflows/pmm-mcp-deploy.yml` 在 push 到 main、或手动触发（workflow_dispatch）时运行：测试 → 直连 Cloudflare API 部署 → `/health` 与 `/mcp` 初始化冒烟。默认绑定 `pmm-mcp.chenmilin.xyz`；可用仓库 Variables 覆盖 `PMM_MCP_HOSTNAME` / `PMM_ZONE_NAME` / `PMM_ZONE_ID` / `PMM_URL` / `PMM_METRICS_UID` / `PMM_CLICKHOUSE_UID`。

仓库 Secrets：`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`。

本地手动部署（可选，在 `pmm-mcp` 目录执行 `npm ci` 之后）：

```bash
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run deploy
```

## DSH 连接

DSH MCP 客户端配置 `serverName: pmm`、`transport: streamable-http`、`url: https://pmm-mcp.chenmilin.xyz/mcp`，并在 `headers` 里放 `Authorization: Bearer <PMM token>`。令牌只放本机配置或环境变量，不能提交到仓库。

## 工具

- `pmm_promql` / `pmm_promql_range` / `pmm_metric_names` / `pmm_metric_metadata` / `pmm_label_names` / `pmm_label_values`
- `pmm_list_services` / `pmm_whoami` / `pmm_deeplink`
- `pmm_qan_top_queries` / `pmm_qan_by_service` / `pmm_qan_query_detail` / `pmm_qan_sql` / `pmm_qan_schema`
- `pmm_list_alerts` / `pmm_alert_rules` / `pmm_list_silences`
- `pmm_search_dashboards` / `pmm_dashboard_queries` / `pmm_annotations`

`pmm_qan_sql` 对输入执行 `SELECT/WITH` 文本检查，结果默认裁剪到 200 行（上限 1000）。文本检查不能代替 Grafana/ClickHouse 的授权；请使用最小权限令牌并在上游强制只读权限。

## 请求限制与审计

- 单个 JSON-RPC 请求体最多 64 KiB，每个批次最多 8 条消息；超限返回 HTTP 413（`-32010` / `-32011`），不查询 PMM。
- 单个 PMM 响应体及整个 MCP 响应体分别最多 8 MiB；超限时缩小查询范围或拆分批次。MCP 响应体超限返回 JSON-RPC 错误 `-32012`，不会返回部分批次结果。
- Worker 审计仅记录事件、结果类别、已注册工具名和（适用时）上游 HTTP 状态码，不记录令牌、工具参数、PMM URL、RPC ID 或上游响应正文。Cloudflare Worker 日志启用，逐次调用日志关闭。

## 已知限制

- PMM 2.x 的 `/v1` 接口不接受 Viewer service account token，所以全部走 Grafana 数据源代理（与社区 `pmm-mcp` 相同的路径）。
- 不提供真实数据库的 `EXPLAIN` / 表结构 DDL / 索引查询；要做执行计划级优化建议，需要另接只读数据库 MCP。

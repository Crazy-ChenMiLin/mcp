# PMM MCP Server（Cloudflare Worker）

独立只读 MCP Server：把 PMM 的慢 SQL（Query Analytics）、PromQL 指标、服务状态、告警、静默与仪表盘查询暴露给 AI 客户端。

- 部署地址：`https://pmm-mcp.chenmilin.xyz/mcp`（健康检查 `GET /health`）
- 传输：Streamable HTTP + JSON-RPC 2.0，单次 `POST /mcp`，无状态、无会话
- 上游：PMM 2.x/3.x 的 Grafana 数据源代理（Prometheus / ClickHouse QAN `pmm.metrics`）
- 鉴权：客户端在 MCP 连接头携带 `Authorization: Bearer <PMM Grafana service account token>`；Worker 透传令牌，不保存、不落盘
- 只读：20 个查询工具，不含静默/标注等写工具
- 站点目录已登记在 `/mcp`（数据源 `zhiguang_fe/src/data/mcpServices.ts`）：页面读取 `/health` 的 `ok`、`service`、`tools`，按 `service === "pmm-mcp"` 与 `tools === 20` 判在线，与部署冒烟断言一致

## 目录

- `src/worker.js`：Worker 入口与 20 个只读工具（无第三方依赖）
- `scripts/build.mjs`：复制 `src/worker.js` 到 `dist/worker.js`
- `scripts/deploy-cf.mjs`：直连 Cloudflare API 上传脚本并绑定自定义域名
- `test/worker.test.mjs`：离线 `fetch` 桩，验证工具路由、鉴权、SQL 校验与结果裁剪

## 本地验证

```bash
cd pmm-mcp
npm test
```

## 部署

GitHub Actions 工作流 `.github/workflows/pmm-mcp-deploy.yml` 在 push 到 main、或手动触发（workflow_dispatch）时运行：测试 → 直连 Cloudflare API 部署 → `/health` 与 `/mcp` 初始化冒烟。默认绑定 `pmm-mcp.chenmilin.xyz`；可用仓库 Variables 覆盖 `PMM_MCP_HOSTNAME` / `PMM_ZONE_NAME` / `PMM_ZONE_ID` / `PMM_URL` / `PMM_METRICS_UID` / `PMM_CLICKHOUSE_UID`。

仓库 Secrets：`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`。

本地手动部署（可选）：

```bash
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/deploy-cf.mjs
```

## DSH 连接

DSH MCP 客户端配置 `serverName: pmm`、`transport: streamable-http`、`url: https://pmm-mcp.chenmilin.xyz/mcp`，并在 `headers` 里放 `Authorization: Bearer <PMM token>`。令牌只放本机配置或环境变量，不能提交到仓库。

## 工具

- `pmm_promql` / `pmm_promql_range` / `pmm_metric_names` / `pmm_metric_metadata` / `pmm_label_names` / `pmm_label_values`
- `pmm_list_services` / `pmm_whoami` / `pmm_deeplink`
- `pmm_qan_top_queries` / `pmm_qan_by_service` / `pmm_qan_query_detail` / `pmm_qan_sql` / `pmm_qan_schema`
- `pmm_list_alerts` / `pmm_alert_rules` / `pmm_list_silences`
- `pmm_search_dashboards` / `pmm_dashboard_queries` / `pmm_annotations`

`pmm_qan_sql` 只接受单条只读 `SELECT/WITH`，拒绝多语句、注释、引号标识符、`SETTINGS/INTO/FORMAT` 与表函数，结果默认裁剪到 200 行（上限 1000）。

## 已知限制

- PMM 2.x 的 `/v1` 接口不接受 Viewer service account token，所以全部走 Grafana 数据源代理（与社区 `pmm-mcp` 相同的路径）。
- 不提供真实数据库的 `EXPLAIN` / 表结构 DDL / 索引查询；要做执行计划级优化建议，需要另接只读数据库 MCP。

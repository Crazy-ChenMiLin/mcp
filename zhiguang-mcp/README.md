# 知光独立 MCP Server

知光（ZhiGuang）的 **独立 MCP Server**：单独部署的 Cloudflare Worker，不依赖知光后端代码，也不改知光业务实现；
通过 HTTPS 调用知光公开接口，把知光能力以 MCP（Streamable HTTP + JSON-RPC 2.0）暴露给 AI 客户端。

## 入口

```text
https://mcp.chenmilin.xyz/mcp        （POST JSON-RPC；也接受 /）
https://mcp.chenmilin.xyz/health     （GET 健康检查，返回 {"ok":true,"service":"zhiguang-mcp","version":"1.0.0","tools":81}）
https://mcp.chenmilin.xyz/status     （GET 聚合状态：知光 / PMM / Magpie Memory + 站点矩阵，网站 /mcp 与 /sites 共用）
```

`/status` 在 Worker 端并行探测，浏览器不接触任何密钥；响应只含状态、工具数、HTTP 状态码与耗时。
Cloudflare Cache API 缓存 15 秒，避免页面刷新放大成十几次外部请求；返回给浏览器时使用 `Cache-Control: no-store`，避免站点的 Browser Cache TTL 把状态页长期缓存。

- MCP：知光报自身在线与工具数；PMM 校验 `/health` 的 `ok`、`service=pmm-mcp`、`tools=20`；Magpie Memory 向 MCP 端点发 `tools/list`。
- Magpie：未配置 Worker secret `MAGPIE_STATUS_TOKEN` 时，以网关对匿名请求返回的 401 身份错误判定“在线”（只证明网关可达）；配置后校验并返回实际工具数。探测地址可用 `MAGPIE_STATUS_URL` 覆盖。`MAGPIE_STATUS_TOKEN` 在 Cloudflare Worker 的 Secret 中设置，不要写进仓库。
- 站点：Worker 读取 `${ZG_API_BASE}/api/v1/sites` 的站点目录后逐个探测；当前站点不探测；2xx/3xx/4xx 记为在线、5xx 记为响应异常、超时/网络失败分别记 `timeout`/`offline`。

客户端配置（Streamable HTTP）：

```json
{
  "mcpServers": {
    "zhiguang": { "type": "http", "url": "https://mcp.chenmilin.xyz/mcp" }
  }
}
```

需要登录态的接口：在连接头里加 `Authorization: Bearer <accessToken>`，或单次 `tools/call` 的 `arguments.accessToken` 传令牌。

站点目录已登记在知光站点 `/mcp`（站点仓库 `Crazy-ChenMiLin/Vlog` 的 `zhiguang_fe/src/data/mcpServices.ts`），页面通过 `/status` 读取三个 MCP 的在线状态、工具数与延迟；`/sites` 页面也复用同一份 MCP + 站点状态。

## 工具

- **7 个精选只读工具**：`search_posts`、`get_post`、`get_post_markdown`、`get_feed`、`list_news`、`list_news_channels`、`get_site_directory`
- **全量接口工具**：由本仓库的 `openapi.json` 快照自动生成（快照同步自知光站点仓库的 `zhiguang_be/docs/API interface/openapi.json`），名称即 `operationId`，参数为
  `{"path":{…},"query":{…},"body":{…},"accessToken":"可选"}`
- **不暴露**：`/api/internal/**`、SSE 流式问答（`chatStream`/`qaStream`/`globalQaStream`）、MCP 自身 `/api/v1/mcp`
- 非 JSON 请求体接口会列出但代理只发 JSON（multipart 上传会失败）

## 文件

- `src/worker.js`：Worker 入口（JSON-RPC 分发、精选工具、OpenAPI 代理、Authorization 透传、`/status` 聚合探测）
- `scripts/build.mjs`：读本仓库 `openapi.json` 快照 → 生成工具目录 → 注入 `dist/worker.js`
- `scripts/deploy-cf.mjs`：直连 Cloudflare API 上传 Worker 并绑定自定义域名 `mcp.chenmilin.xyz`
- `scripts/check-consumer-contracts.mjs`：校验 7 个精选工具依赖的接口仍在 `openapi.json` 中
- `test/worker.test.mjs`：Worker 单测（node:test + 本地假上游，含 `/status` 探测与缓存外逻辑）

## 构建 / 测试 / 部署

```bash
cd zhiguang-mcp
npm test                    # 契约检查 + 构建 + 单测
npm run build               # 只生成 dist/worker.js

# 部署（凭据从本机环境读取，不要提交仓库）
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/deploy-cf.mjs
# 或 CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_EMAIL=... CLOUDFLARE_API_KEY=...
```

知光 OpenAPI 变化后由 workflow 自动同步快照并 build + deploy，见下节。

## 自动部署

`.github/workflows/zhiguang-mcp-deploy.yml` 会在以下情况自动部署：

- push 到 main 且改动 `zhiguang-mcp/` 下的代码、配置或 `openapi.json`；
- 每日定时（UTC 21:00，晚于知光站点仓库的 `Docs · API` 20:00 同步）：从 `Crazy-ChenMiLin/Vlog` 拉取最新的 `zhiguang_be/docs/API interface/openapi.json`，有变化时提交并部署；
- 在 Actions 页手动运行 `Deploy · 知光 MCP`。

流程：同步 OpenAPI 快照 → 消费者契约检查 → `npm test` → `node scripts/deploy-cf.mjs` → `https://mcp.chenmilin.xyz/health` 与 `/status` 冒烟检查。

需要 GitHub 仓库 Secrets：`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`；可选 Variables：`MCP_ZONE_ID`、`MCP_HOSTNAME`、`MCP_ZONE_NAME`。本地环境变量方式仍可用于手工部署。

全量工具随 OpenAPI 快照自动生成；7 个精选工具的接口路径由 `scripts/check-consumer-contracts.mjs` 校验。

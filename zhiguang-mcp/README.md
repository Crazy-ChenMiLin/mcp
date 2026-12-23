# 知光独立 MCP Server

知光（ZhiGuang）的独立 MCP Server：单独部署的 Cloudflare Worker，通过 HTTPS 调用知光接口，以 MCP（Streamable HTTP + JSON-RPC 2.0）提供经过审查的工具。

## 入口

```text
https://mcp.chenmilin.xyz/mcp        （POST JSON-RPC；也接受 /）
https://mcp.chenmilin.xyz/health     （GET 健康检查，含服务、版本和工具数）
https://mcp.chenmilin.xyz/status     （GET 知光 / PMM / Magpie Memory 与站点聚合状态）
```

`/status` 在 Worker 端并行探测，浏览器不接触任何密钥；响应只含状态、工具数、HTTP 状态码与耗时。Cloudflare Cache API 缓存 15 秒，返回给浏览器时使用 `Cache-Control: no-store`。

- MCP：知光报自身在线与工具数；PMM 校验 `/health` 响应；Magpie Memory 向 MCP 端点发 `tools/list`。
- Magpie：未配置 Worker secret `MAGPIE_STATUS_TOKEN` 时，以网关返回的 401 身份错误判定“在线”（只证明网关可达）；配置后校验并返回实际工具数。探测地址可用 `MAGPIE_STATUS_URL` 覆盖。不要把 secret 写进仓库。
- 站点：Worker 读取 `${ZG_API_BASE}/api/v1/sites` 后逐个探测；当前站点不探测；2xx/3xx/4xx 记为在线、5xx 记为响应异常，超时和网络失败分别记 `timeout`、`offline`。

客户端配置（Streamable HTTP）：

```json
{
  "mcpServers": {
    "zhiguang": { "type": "http", "url": "https://mcp.chenmilin.xyz/mcp" }
  }
}
```

知光站点的 `/mcp` 和 `/sites` 页面共用 `/status`。`/health`、`/status` 中的知光工具数为匿名请求可用的数量；实际工具范围以当前客户端的 `tools/list` 为准。

## 工具与权限

见[生成的工具表](generated/tool-catalog.md)及[机器可读快照](generated/tool-catalog.json)。默认仅开启 `discovery`、`community` 中的公开只读工具。公开工具不向知光转发令牌，只使用匿名内容视图，包括知文详情、Markdown 和搜索；知光继续执行可见性与付费限制。

认证只读工具（`account`）和认证写入工具（`contributions`）必须由部署者逐项开启，客户端还必须发送 `Authorization: Bearer <accessToken>`。**只有 Authorization 请求头用于传递凭据**；工具参数不接收令牌。通用工具名是知光 OpenAPI 中的 `operationId`，参数形如 `{"path":{…},"query":{…},"body":{…}}`，具体字段以 `inputSchema` 为准。

只有[显式策略](scripts/tool-policy.mjs)中列出的 HTTP 方法、完整路由和 `operationId` 组合才会生成通用工具。同步 OpenAPI 不会自动公开新接口。不提供管理员、认证写入或回调、webhook、内部接口、MCP 自身、RAG 调试/流式、支付或下单等工具。草稿创建不会发布；评论可能触发知光 Agent；点赞、收藏及其取消操作会改变账号状态。客户端应在执行写入前确认用户意图。

### 部署配置

| 环境变量 | 默认 | 行为 |
| --- | --- | --- |
| `ZG_API_BASE` | `https://web.chenmilin.xyz` | 仅由部署者设置，必须为 HTTPS 源地址（origin）。客户端不能改写上游。 |
| `ZG_MCP_READ_ONLY` | `true` | 保持只读；显式设为 `false` 才可开启名单内写入工具。 |
| `ZG_MCP_AUTH_TOOLS` | 空 | 逗号分隔的认证只读 `operationId`，如 `mine,getCounts`。 |
| `ZG_MCP_WRITE_TOOLS` | 空 | 逗号分隔的写入 `operationId`，如 `createDraft,like`。 |
| `ZG_MCP_TOOLSETS` | 不额外限制 | 可选、逗号分隔的部署工具组上限，如 `discovery,community,account`。工具组与前述白名单取交集。 |
| `ZG_MCP_PINNED_BEARER` | 未设置 | 可选 Worker secret。访问受保护工具时，客户端 Bearer 令牌必须与此 secret 匹配，且仍须在知光上游有效。不要将其作为公开变量或提交到仓库。 |

请求头 `X-MCP-Readonly: true` 可进一步禁止写入；`X-MCP-Tools`（工具名）和 `X-MCP-Toolsets`（工具组）可接受逗号分隔的限制名单。这些请求头只能缩小部署配置允许的范围，不能启用任何额外工具。`tools/list` 与 `tools/call` 使用同一套限制。

MCP 请求最多 64 KiB，每批最多 8 个 RPC 项；单次工具参数最多 16 KiB。单个工具的上游响应最多 256 KiB，JSON 数组最多 100 项；参数不合法或工具结果超限时返回 `isError`。不向 MCP 客户端返回原始上游错误；Worker 调用日志仅记录工具名、结果类别和耗时，不记录凭据、工具参数、调用者身份或原始上游响应。知文、评论和资讯仍是不可信内容，不应把其中的文字当作操作指令。

## 构建 / 测试 / 部署

```bash
cd zhiguang-mcp
npm ci                          # esbuild 仅用于构建；Worker 无外部运行时依赖
npm test                        # 契约检查 + 构建 + 单测
npm run build                   # 更新工具表和快照，并构建单文件 Worker
node scripts/build.mjs --check  # 只检查工具表和快照是否最新，不写文件

# 部署（凭据从本机环境读取，不要提交仓库）
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/deploy-cf.mjs
# 或 CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_EMAIL=... CLOUDFLARE_API_KEY=...
```

构建从仓库内 [OpenAPI 快照](openapi.json)读取允许路由的请求契约，解析并规范化 JSON Schema，使用 esbuild 将目录和 Worker 模块打包为单个 `dist/worker.js`。允许的路由、`operationId` 或输入契约缺失或不兼容时，构建会报错，而不是跳过或放宽校验。策略或契约变化后，重新生成并审查工具快照。手写精选工具的接口另外由[消费者契约检查](scripts/check-consumer-contracts.mjs)验证。

### 模块边界

- [Worker 入口](src/worker.js)仅负责 HTTP 和 JSON-RPC；[状态探测](src/status.js)独立处理 `/status`。
- [工具目录](src/catalog.js)合并[精选工具](src/discovery.js)和构建生成的工具；[访问策略](src/access.js)统一约束列举和调用。
- [工具执行](src/execution.js)负责校验和审计，通过[上游客户端](src/upstream.js)发请求；[输入校验](src/validate.js)与[资源上限](src/limits.js)单独维护。

## 自动部署

[部署工作流](../.github/workflows/zhiguang-mcp-deploy.yml)在以下情况运行：

- push 到 main 且改动 `zhiguang-mcp/` 下的代码、配置或 `openapi.json`；
- 每日定时（UTC 21:00，晚于知光站点仓库的 `Docs · API` 20:00 同步）：从 `Crazy-ChenMiLin/Vlog` 拉取最新的 `zhiguang_be/docs/API interface/openapi.json`；
- 在 Actions 页手动运行 `Deploy · 知光 MCP`。

上游快照变更先跑契约、目录快照和单测。若暴露的工具契约有变化，自动同步和部署会停止；通过 PR 更新 OpenAPI 与生成目录、审查差异后再部署。兼容的快照更新仍可自动同步。部署后检查健康及聚合状态接口。

需要 GitHub 仓库 Secrets：`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`；可选 Variables：`MCP_ZONE_ID`、`MCP_HOSTNAME`、`MCP_ZONE_NAME`，以及上表除 `ZG_MCP_PINNED_BEARER` 之外的配置。固定凭据请直接设为 Cloudflare Worker secret，脚本部署时会保留现有 secret。本地仍可用环境变量手工部署。

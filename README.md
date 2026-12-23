# MCP Server 仓库

这个仓库维护知光 / PMM 的 MCP 服务，两个服务各自独立构建、测试与部署（均为 Cloudflare Worker，无第三方运行时依赖）：

| 目录 | 服务 | 说明 |
| --- | --- | --- |
| [`zhiguang-mcp/`](zhiguang-mcp/) | 知光 MCP | 默认只读；[工具目录](zhiguang-mcp/generated/tool-catalog.md)由显式白名单和 OpenAPI 快照生成。入口 `https://mcp.chenmilin.xyz/mcp`，健康检查 `/health`，聚合状态 `/status` |
| [`pmm-mcp/`](pmm-mcp/) | PMM MCP | 只读查询 PMM 的慢 SQL、PromQL 指标、服务、告警、静默与仪表盘。入口 `https://pmm-mcp.chenmilin.xyz/mcp`，健康检查 `/health` |

知光站点（`web.chenmilin.xyz`，仓库 `Crazy-ChenMiLin/Vlog`）的 `/mcp`、`/sites` 页面会读取知光 MCP 的 `/status` 展示服务在线状态；站点侧登记在 `zhiguang_fe/src/data/mcpServices.ts`。

## 目录

```text
zhiguang-mcp/     知光 MCP Worker：src/worker.js、scripts/build.mjs、scripts/deploy-cf.mjs、openapi.json 快照、单测
pmm-mcp/          PMM MCP Worker：src/worker.js、scripts/build.mjs、scripts/deploy-cf.mjs、单测
.github/workflows/ 每个服务的 CI 与自动部署（按目录路径触发）
```

## 本地测试

```bash
npm --prefix zhiguang-mcp ci && npm --prefix zhiguang-mcp test
npm --prefix pmm-mcp ci && npm --prefix pmm-mcp test
```

## 自动部署

| 工作流 | 触发 | 说明 |
| --- | --- | --- |
| `zhiguang-mcp-ci.yml` | PR / push main（`zhiguang-mcp/**`）/ 手动 | 契约检查 + 构建 + 单测 |
| `zhiguang-mcp-deploy.yml` | push main（`zhiguang-mcp/**`）/ 每日 UTC 21:00 / 手动 | 同步知光 OpenAPI 快照 → 测试 → 部署 → `/health`、`/status` 冒烟 |
| `pmm-mcp-ci.yml` | PR / push main（`pmm-mcp/**`）/ 手动 | 构建 + 单测 |
| `pmm-mcp-deploy.yml` | push main（`pmm-mcp/**`）/ 手动 | 测试 → 部署 → `/health`、`/mcp` 初始化冒烟 |

两个 deploy 工作流都需要仓库 Secrets：`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`；可选 Variables 见各子目录 README。知光 OpenAPI 快照的唯一来源是 Vlog 仓库的 `zhiguang_be/docs/API interface/openapi.json`，`zhiguang-mcp-deploy.yml` 会定期或手动同步到 `zhiguang-mcp/openapi.json`。

## 相关仓库

- 站点 / 后端 / CLI：`Crazy-ChenMiLin/Vlog`
- Magpie Memory：`Crazy-ChenMiLin/dsh-magpie-memory`

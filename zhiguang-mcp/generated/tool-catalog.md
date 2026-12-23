<!-- 此文件由 node scripts/build.mjs 生成，请勿手工编辑。 -->
# 知光 MCP 工具目录

默认仅开启公开只读工具。部署者还可以进一步缩小工具范围；认证工具不会因客户端提供令牌而自动开启。

| 工具 | 工具组 | 访问 | 操作 | 默认开启 | 上游接口 |
| --- | --- | --- | --- | --- | --- |
| `search_posts` | `discovery` | 公开 | 只读 | 是 | `GET /api/v1/search` |
| `get_post` | `discovery` | 公开 | 只读 | 是 | `GET /api/v1/knowposts/detail/{id}` |
| `get_post_markdown` | `discovery` | 公开 | 只读 | 是 | `GET /api/v1/geo/posts/{id}.md` |
| `get_feed` | `discovery` | 公开 | 只读 | 是 | `GET /api/v1/knowposts/feed` |
| `list_news` | `discovery` | 公开 | 只读 | 是 | `GET /api/v1/know-posts-bot/feed` |
| `list_news_channels` | `discovery` | 公开 | 只读 | 是 | `GET /api/v1/know-posts-bot/channels` |
| `get_site_directory` | `discovery` | 公开 | 只读 | 是 | `GET /api/v1/geo/llms.txt` |
| `list` | `community` | 公开 | 只读 | 是 | `GET /api/v1/comments` |
| `suggest` | `community` | 公开 | 只读 | 是 | `GET /api/v1/search/suggest` |
| `listSites` | `community` | 公开 | 只读 | 是 | `GET /api/v1/sites` |
| `mine` | `account` | 认证 | 只读 | 否 | `GET /api/v1/knowposts/mine` |
| `getCounts` | `account` | 认证 | 只读 | 否 | `GET /api/v1/counter/{etype}/{eid}` |
| `myWorks` | `account` | 认证 | 只读 | 否 | `GET /api/v1/market/listings/mine` |
| `createDraft` | `contributions` | 认证 | 写入 | 否 | `POST /api/v1/knowposts/drafts` |
| `create_1` | `contributions` | 认证 | 写入 | 否 | `POST /api/v1/comments` |
| `like` | `contributions` | 认证 | 写入 | 否 | `POST /api/v1/action/like` |
| `unlike` | `contributions` | 认证 | 写入 | 否 | `POST /api/v1/action/unlike` |
| `fav` | `contributions` | 认证 | 写入 | 否 | `POST /api/v1/action/fav` |
| `unfav` | `contributions` | 认证 | 写入 | 否 | `POST /api/v1/action/unfav` |

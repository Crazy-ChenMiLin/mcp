// Security boundary: adding OpenAPI operations does not add MCP tools.
// Review the method, exact route, operationId, upstream auth and effects together.
export const GENERIC_TOOL_POLICY = [
  { method: "GET", path: "/api/v1/comments", operationId: "list", toolset: "community", access: "public", query: ["postId", "page", "size"], requiredQuery: ["postId"] },
  { method: "GET", path: "/api/v1/search/suggest", operationId: "suggest", toolset: "community", access: "public", query: ["prefix", "size"], requiredQuery: ["prefix"] },
  { method: "GET", path: "/api/v1/sites", operationId: "listSites", toolset: "community", access: "public", query: ["q", "category"] },
  { method: "GET", path: "/api/v1/knowposts/mine", operationId: "mine", toolset: "account", access: "authenticated", query: ["page", "size"] },
  { method: "GET", path: "/api/v1/counter/{etype}/{eid}", operationId: "getCounts", toolset: "account", access: "authenticated", query: ["metrics"] },
  { method: "GET", path: "/api/v1/market/listings/mine", operationId: "myWorks", toolset: "account", access: "authenticated", query: ["page", "size"] },
  { method: "POST", path: "/api/v1/knowposts/drafts", operationId: "createDraft", toolset: "contributions", access: "authenticated", idempotent: false },
  { method: "POST", path: "/api/v1/comments", operationId: "create_1", toolset: "contributions", access: "authenticated", body: ["postId", "content"], idempotent: false },
  { method: "POST", path: "/api/v1/action/like", operationId: "like", toolset: "contributions", access: "authenticated", body: ["entityId", "entityType"], idempotent: true },
  { method: "POST", path: "/api/v1/action/unlike", operationId: "unlike", toolset: "contributions", access: "authenticated", body: ["entityId", "entityType"], idempotent: true },
  { method: "POST", path: "/api/v1/action/fav", operationId: "fav", toolset: "contributions", access: "authenticated", body: ["entityId", "entityType"], idempotent: true },
  { method: "POST", path: "/api/v1/action/unfav", operationId: "unfav", toolset: "contributions", access: "authenticated", body: ["entityId", "entityType"], idempotent: true },
];

// Runtime descriptors (including input schemas) come from the assembled Worker.
// These route labels are for documentation and an independent OpenAPI route check.
export const DISCOVERY_TOOL_ROUTES = {
  search_posts: "/api/v1/search",
  get_post: "/api/v1/knowposts/detail/{id}",
  get_post_markdown: "/api/v1/geo/posts/{id}.md",
  get_feed: "/api/v1/knowposts/feed",
  list_news: "/api/v1/know-posts-bot/feed",
  list_news_channels: "/api/v1/know-posts-bot/channels",
  get_site_directory: "/api/v1/geo/llms.txt",
};

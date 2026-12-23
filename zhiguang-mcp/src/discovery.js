export const FRIENDLY = [
  {
    name: "search_posts",
    description: "在知光社区搜索公开知文。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词" },
        size: { type: "integer", minimum: 1, maximum: 20, description: "返回条数，默认 5" },
        tags: { type: "string", description: "标签过滤，逗号分隔，可选" },
        priceType: { type: "string", enum: ["all", "free", "paid"], description: "价格筛选，默认 all" },
      },
      required: ["query"],
    },
    request: (args) => {
      const query = {};
      query.q = requireString(args, "query");
      query.size = clamp(intArg(args, "size", 5), 1, 20);
      if (args.tags) query.tags = String(args.tags);
      if (args.priceType) query.priceType = String(args.priceType);
      return { method: "GET", path: "/api/v1/search", query };
    },
  },
  {
    name: "get_post",
    description: "按 ID 读取知文详情；付费知文仅返回标题与摘要。",
    inputSchema: {
      type: "object",
      properties: { postId: { type: "integer", description: "知文 ID" } },
      required: ["postId"],
    },
    request: (args) => ({ method: "GET", path: `/api/v1/knowposts/detail/${encodeURIComponent(String(requireInt(args, "postId")))}` }),
  },
  {
    name: "get_post_markdown",
    description: "按 ID 读取公开知文 Markdown 原文；付费未解锁只返回摘要。",
    inputSchema: {
      type: "object",
      properties: { postId: { type: "integer", description: "知文 ID" } },
      required: ["postId"],
    },
    request: (args) => ({ method: "GET", path: `/api/v1/geo/posts/${encodeURIComponent(String(requireInt(args, "postId")))}.md` }),
  },
  {
    name: "get_feed",
    description: "分页读取知光首页公开知文流。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        size: { type: "integer", minimum: 1, maximum: 50, description: "每页条数，默认 10" },
        priceType: { type: "string", enum: ["all", "free", "paid"], description: "价格筛选，默认 all" },
      },
    },
    request: (args) => {
      const query = {
        page: Math.max(intArg(args, "page", 1), 1),
        size: clamp(intArg(args, "size", 10), 1, 50),
      };
      if (args.priceType) query.priceType = String(args.priceType);
      return { method: "GET", path: "/api/v1/knowposts/feed", query };
    },
  },
  {
    name: "list_news",
    description: "分页读取抓取的资讯 Feed。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        size: { type: "integer", minimum: 1, maximum: 50, description: "每页条数，默认 20" },
        channel: { type: "string", description: "来源频道，可选" },
      },
    },
    request: (args) => {
      const query = {
        page: Math.max(intArg(args, "page", 1), 1),
        size: clamp(intArg(args, "size", 20), 1, 50),
      };
      if (args.channel) query.channel = String(args.channel);
      return { method: "GET", path: "/api/v1/know-posts-bot/feed", query };
    },
  },
  {
    name: "list_news_channels",
    description: "读取资讯来源频道及各自条数。",
    inputSchema: { type: "object", properties: {} },
    request: () => ({ method: "GET", path: "/api/v1/know-posts-bot/channels" }),
  },
  {
    name: "get_site_directory",
    description: "读取 llmstxt.org 格式的站点目录（站点介绍与最新公开知文）。",
    inputSchema: { type: "object", properties: {} },
    request: () => ({ method: "GET", path: "/api/v1/geo/llms.txt" }),
  },
];

function requireString(args, key) {
  if (typeof args[key] !== "string" || !args[key].trim()) throw new Error("参数 " + key + " 必须是非空字符串");
  return args[key].trim();
}

function intArg(args, key, fallback) {
  if (args[key] === undefined || args[key] === null) return fallback;
  const n = Number(args[key]);
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error("参数 " + key + " 必须是整数");
  return n;
}

function requireInt(args, key) {
  if (args[key] === undefined || args[key] === null || args[key] === "") throw new Error("参数 " + key + " 必须是整数");
  return intArg(args, key, 0);
}

function clamp(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

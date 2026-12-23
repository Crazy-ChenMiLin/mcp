// 独立 MCP Server 单测（node --test）：假上游替代知光 API，验证协议、工具目录、鉴权透传与错误处理。
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../dist/worker.js";

const BASE = "https://web.chenmilin.xyz";
const ENV = { ZG_API_BASE: BASE };
const upstream = [];

beforeEach(() => {
  upstream.length = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const headers = init.headers || {};
    upstream.push({ url, method: init.method || "GET", headers, body: init.body, redirect: init.redirect });
    const u = new URL(url);
    if (u.pathname === "/api/v1/search") {
      return new Response(JSON.stringify({ items: [], q: u.searchParams.get("q") }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ path: u.pathname, method: init.method || "GET" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
});

async function rpc(body, headers = {}, env = ENV) {
  const req = new Request("https://mcp.chenmilin.xyz/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(req, env);
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

test("health endpoint reports tool count", async () => {
  const res = await worker.fetch(new Request("https://mcp.chenmilin.xyz/health"), ENV);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  const listing = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(data.tools, listing.json.result.tools.length);
  assert.equal(data.tools, 10);
});

const statusResponse = (body, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test("status endpoint probes MCP services and sites with per-service states", async () => {
  const requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    requests.push({ url, method: init.method || "GET", headers: init.headers || {} });
    if (url === `${BASE}/api/v1/sites`) {
      return statusResponse({
        items: [
          { id: "web", name: "知光社区", url: "https://web.chenmilin.xyz", status: "current" },
          { id: "job", name: "Get Jobs", url: "https://job.chenmilin.xyz", status: "online" },
          { id: "ai", name: "ChenMiLin AI", url: "https://ai.chenmilin.xyz", status: "online" },
          { id: "openlist", name: "OpenList", url: "https://openlist.chenmilin.xyz", status: "online" },
        ],
        total: 4,
      });
    }
    if (url === "https://pmm-mcp.chenmilin.xyz/health") {
      return statusResponse({ ok: true, service: "pmm-mcp", tools: 20 });
    }
    if (url === "https://api.chenmilin.xyz/mcp/magpie/memory") {
      return statusResponse({ error: { type: "authentication_error", message: "no API key was sent" } }, 401);
    }
    if (url === "https://job.chenmilin.xyz") return statusResponse("<html>ok</html>");
    if (url === "https://ai.chenmilin.xyz") return statusResponse("bad gateway", 503);
    if (url === "https://openlist.chenmilin.xyz") {
      const aborted = new Error("aborted");
      aborted.name = "AbortError";
      throw aborted;
    }
    throw new Error(`unexpected status probe: ${url}`);
  };

  const res = await worker.fetch(new Request("https://mcp.chenmilin.xyz/status"), ENV);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(data.ok, true);
  assert.ok(data.checkedAt);
  assert.ok(!requests.some((r) => r.url === "https://web.chenmilin.xyz"), "current site is not probed");

  const mcp = Object.fromEntries(data.mcp.map((item) => [item.id, item]));
  assert.equal(mcp.zhiguang.status, "online");
  assert.equal(mcp.zhiguang.tools, 10);
  assert.equal(mcp.pmm.status, "online");
  assert.equal(mcp.pmm.tools, 20);
  assert.equal(mcp["magpie-memory"].status, "online");
  assert.equal(mcp["magpie-memory"].httpStatus, 401);
  assert.equal(mcp["magpie-memory"].authRequired, true);
  assert.ok(!requests.some((r) => r.url === "https://api.chenmilin.xyz/mcp/magpie/memory" && r.headers.Authorization));

  const sites = Object.fromEntries(data.sites.map((item) => [item.id, item]));
  assert.equal(sites.web.status, "current");
  assert.equal(sites.job.status, "online");
  assert.equal(sites.ai.status, "invalid");
  assert.equal(sites.openlist.status, "timeout");
});

test("status endpoint uses the optional Magpie token to count MCP tools", async () => {
  let magpieAuth = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === `${BASE}/api/v1/sites`) return statusResponse({ items: [], total: 0 });
    if (url === "https://pmm-mcp.chenmilin.xyz/health") {
      return statusResponse({ ok: true, service: "pmm-mcp", tools: 20 });
    }
    if (url === "https://api.chenmilin.xyz/mcp/magpie/memory") {
      magpieAuth = (init.headers || {}).Authorization;
      return statusResponse({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }] },
      });
    }
    throw new Error(`unexpected status probe: ${url}`);
  };

  const res = await worker.fetch(new Request("https://mcp.chenmilin.xyz/status"), {
    ...ENV,
    MAGPIE_STATUS_TOKEN: "status-token",
  });
  const data = await res.json();
  const magpie = data.mcp.find((item) => item.id === "magpie-memory");
  assert.equal(magpieAuth, "Bearer status-token");
  assert.equal(magpie.status, "online");
  assert.equal(magpie.tools, 4);
  assert.equal(magpie.authRequired, undefined);
});

test("status endpoint marks PMM invalid when the health payload disagrees", async () => {
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === `${BASE}/api/v1/sites`) return statusResponse({ items: [], total: 0 });
    if (url === "https://pmm-mcp.chenmilin.xyz/health") {
      return statusResponse({ ok: true, service: "pmm-mcp", tools: 19 });
    }
    if (url === "https://api.chenmilin.xyz/mcp/magpie/memory") {
      return statusResponse({ error: { type: "authentication_error" } }, 401);
    }
    throw new Error(`unexpected status probe: ${url}`);
  };

  const res = await worker.fetch(new Request("https://mcp.chenmilin.xyz/status"), ENV);
  const data = await res.json();
  const pmm = data.mcp.find((item) => item.id === "pmm");
  assert.equal(pmm.status, "invalid");
  assert.equal(pmm.tools, 19);
});

test("initialize negotiates protocol and returns server info", async () => {
  const { json } = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(json.result.protocolVersion, "2025-03-26");
  assert.equal(json.result.serverInfo.name, "zhiguang-mcp");
  assert.deepEqual(json.result.capabilities, { tools: { listChanged: false } });
  const fallback = await rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal(fallback.json.result.protocolVersion, "2025-06-18");
});

test("notifications return 202 and unknown method returns -32601", async () => {
  const notif = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notif.status, 202);
  const bad = await rpc({ jsonrpc: "2.0", id: 3, method: "nope" });
  assert.equal(bad.json.error.code, -32601);
});

test("malformed protocol negotiation does not crash the worker", async () => {
  const malformed = await rpc({ jsonrpc: "1.0", id: 1, method: "initialize" });
  assert.equal(malformed.json.error.code, -32600);
  const fallback = await rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: { toString: null } } });
  assert.equal(fallback.json.result.protocolVersion, "2025-06-18");
});

test("default catalog includes only explicit public read tools and annotations", async () => {
  const { json } = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  const names = json.result.tools.map((t) => t.name);
  for (const friendly of ["search_posts", "get_post", "get_post_markdown", "get_feed", "list_news", "list_news_channels", "get_site_directory"]) {
    assert.ok(names.includes(friendly), `missing friendly ${friendly}`);
  }
  assert.deepEqual(names.filter((name) => ["list", "suggest", "listSites"].includes(name)).sort(), ["list", "listSites", "suggest"]);
  assert.equal(names.length, 10);
  assert.ok(json.result.tools.every((tool) => tool.annotations.readOnlyHint === true));
});

test("friendly search_posts maps to /api/v1/search and returns content", async () => {
  const { json } = await rpc({
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "search_posts", arguments: { query: "知光", size: 3 } },
  });
  assert.equal(json.result.isError, false);
  assert.equal(JSON.parse(json.result.content[0].text).q, "知光");
  assert.equal(upstream.length, 1);
  assert.ok(upstream[0].url.includes("/api/v1/search?"));
  assert.ok(upstream[0].url.includes("size=3"));
});

const call = async (name, args = {}, headers, env) => (await rpc({
  jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
}, headers, env)).json.result;
const list = async (headers, env) => (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, headers, env)).json.result.tools;
const authorization = { Authorization: "Bearer test-credential" };
const WRITE_ENV = { ...ENV, ZG_MCP_READ_ONLY: "false", ZG_MCP_WRITE_TOOLS: "createDraft,login,approval,delete_1,rpc,ingest" };

test("writes need operator opt-in and connection credentials; client can only narrow", async () => {
  const headers = { ...authorization, "X-MCP-Readonly": "false", "X-MCP-Tools": "createDraft,login,approval,delete_1,rpc,ingest" };
  assert.deepEqual(await list(headers, { ...WRITE_ENV, ZG_MCP_READ_ONLY: "true" }), []);
  assert.deepEqual(await list(headers, { ...WRITE_ENV, ZG_MCP_WRITE_TOOLS: "" }), []);
  assert.deepEqual(await list({ "X-MCP-Tools": "createDraft" }, WRITE_ENV), []);
  assert.deepEqual((await list(headers, WRITE_ENV)).map((tool) => tool.name), ["createDraft"]);
  assert.equal((await list(headers, WRITE_ENV))[0].annotations.readOnlyHint, false);
  for (const name of ["login", "approval", "delete_1", "rpc", "ingest", "create_1"]) {
    assert.equal((await call(name, {}, headers, WRITE_ENV)).isError, true);
  }
  assert.equal((await call("createDraft", {}, { ...headers, "X-MCP-Readonly": "true" }, WRITE_ENV)).isError, true);
  assert.equal((await call("createDraft", {}, { ...headers, "X-MCP-Toolsets": "discovery" }, WRITE_ENV)).isError, true);
  assert.equal((await call("createDraft", {}, headers, { ...WRITE_ENV, ZG_MCP_TOOLSETS: "discovery" })).isError, true);
  assert.equal(upstream.length, 0);
  assert.equal((await call("createDraft", {}, headers, WRITE_ENV)).isError, false);
  assert.equal(upstream[0].method, "POST");
  assert.equal(upstream[0].redirect, "manual");
  assert.equal(upstream[0].headers.Authorization, authorization.Authorization);
  const write = { ...WRITE_ENV, ZG_MCP_WRITE_TOOLS: "create_1" };
  for (const body of [{ postId: "42" }, { postId: "42", content: "ok", authorId: "7" }]) {
    assert.equal((await call("create_1", { body }, authorization, write)).isError, true);
  }
  assert.equal(upstream.length, 1);
  const body = { postId: "42", content: "demo" };
  assert.equal((await call("create_1", { body }, authorization, write)).isError, false);
  assert.deepEqual(JSON.parse(upstream[1].body), body);
});

test("protected tools pin the connection credential when configured; public tools stay anonymous", async () => {
  const env = { ...ENV, ZG_MCP_AUTH_TOOLS: "mine,getCounts", ZG_MCP_PINNED_BEARER: "test-credential" };
  assert.equal((await call("mine", {}, { Authorization: "Bearer wrong" }, env)).isError, true);
  assert.equal((await call("mine", { accessToken: "other" }, authorization, env)).isError, true);
  assert.equal((await call("getCounts", { path: { etype: "post", eid: ".." } }, authorization, env)).isError, true);
  assert.equal(upstream.length, 0);
  assert.equal((await call("mine", {}, authorization, env)).isError, false);
  assert.equal(upstream[0].headers.Authorization, authorization.Authorization);
  assert.equal((await call("search_posts", { query: "test" }, authorization, env)).isError, false);
  assert.equal(upstream[1].headers.Authorization, undefined);
});

test("upstream errors and audit records do not contain user content or credentials", async (t) => {
  const logger = t.mock.method(console, "log", () => {});
  globalThis.fetch = async () => new Response("upstream-private-message", { status: 401 });
  const out = await call("search_posts", { query: "private-query" }, authorization);
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /HTTP 401/);
  assert.doesNotMatch(out.content[0].text, /upstream-private-message/);
  assert.equal((await call("unknown-private-tool")).isError, true);
  const logs = logger.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  assert.deepEqual(logs.map(({ event, tool, outcome }) => [event, tool, outcome]), [
    ["mcp_tool_call", "search_posts", "upstream_401"], ["mcp_tool_call", "unknown", "denied"],
  ]);
  assert.doesNotMatch(JSON.stringify(logs), /private|test-credential/);
});

test("tools/call notification gets 202 with no body", async () => {
  const notif = await rpc({ jsonrpc: "2.0", method: "tools/call", params: { name: "list_news_channels", arguments: {} } });
  assert.equal(notif.status, 202);
  assert.equal(notif.json, null);
  assert.equal(upstream.length, 0);
});

test("POST to unknown path is 404 and invalid arguments never reach upstream", async () => {
  const req = new Request("https://mcp.chenmilin.xyz/other", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const res = await worker.fetch(req, ENV);
  assert.equal(res.status, 404);

  for (const args of [null, [], {}, { query: 42 }, { query: "hi", size: 21 }, { query: "hi", accessToken: "x" }]) {
    const bad = await call("search_posts", args);
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /参数校验失败/);
  }
  assert.equal((await call("suggest", { query: {} })).isError, true);
  assert.match((await call("search_posts", { query: "你".repeat(6000) })).content[0].text, /参数过大/);
  assert.equal(upstream.length, 0);
});

test("request, batch, upstream byte and nested row budgets are enforced", async () => {
  assert.equal((await rpc({ pad: "你".repeat(24000) })).status, 413);
  assert.equal((await rpc(Array.from({ length: 9 }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" })))).status, 400);
  assert.equal(upstream.length, 0);
  globalThis.fetch = async () => new Response("你".repeat(90000));
  assert.match((await call("get_site_directory")).content[0].text, /超出限制/);
  globalThis.fetch = async () => Response.json({ data: { rows: Array.from({ length: 101 }, () => 1) } });
  assert.match((await call("get_feed")).content[0].text, /超出限制/);
  globalThis.fetch = async () => Response.json({ data: { rows: Array.from({ length: 100 }, () => 1) } });
  assert.equal((await call("get_feed")).isError, false);
});

test("batch request returns results in order and skips notifications", async () => {
  const batch = await rpc([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ]);
  assert.ok(Array.isArray(batch.json));
  assert.equal(batch.json.length, 2);
  assert.equal(batch.json[0].id, 1);
  assert.equal(batch.json[1].id, 2);
});

import assert from "node:assert/strict";
import test from "node:test";
import worker, { toolDefinitions, validateSelect } from "../src/worker.js";
import bundledWorker from "../dist/worker.js";
import { MAX_BATCH_ITEMS, MAX_REQUEST_BYTES, MAX_UPSTREAM_BYTES } from "../src/guardrails.js";

const ENV = {
  PMM_URL: "https://pmm.test",
  PMM_METRICS_UID: "METRICS_UID",
  PMM_CLICKHOUSE_UID: "CLICKHOUSE_UID",
};

const viaWorker = (path, init = {}) =>
  worker.fetch(new Request(`https://pmm-mcp.test${path}`, init), ENV);

const rpcRequest = (body, { auth = "Bearer test-token", path = "/mcp" } = {}) =>
  viaWorker(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(auth ? { Authorization: auth } : {}),
    },
    body: JSON.stringify(body),
  });

function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const req = { url: String(url), init };
    calls.push(req);
    const result = await handler(req);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result.body), {
      status: result.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

test("health reports pmm-mcp with 20 tools", async () => {
  const response = await viaWorker("/health");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "pmm-mcp");
  assert.equal(body.tools, 20);
  assert.equal(toolDefinitions.length, 20);
  assert.equal(body.version, "1.1.0");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const bundled = await bundledWorker.fetch(new Request("https://pmm-mcp.test/health"), ENV);
  assert.deepEqual(await bundled.json(), body);
});

test("initialize, tools/list and missing-auth tool error", async () => {
  const init = await rpcRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  }, { auth: "" });
  assert.equal(init.status, 200);
  const initBody = await init.json();
  assert.equal(initBody.result.protocolVersion, "2025-06-18");
  assert.equal(initBody.result.serverInfo.name, "pmm-mcp");

  const list = await rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = (await list.json()).result.tools;
  const names = tools.map(tool => tool.name);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, tool.name === "pmm_qan_sql" ? undefined : true);
  }
  assert.equal(names.length, 20);
  assert.ok(names.includes("pmm_qan_top_queries"));
  assert.ok(names.includes("pmm_qan_sql"));
  assert.ok(names.includes("pmm_whoami"));

  const call = await rpcRequest(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pmm_list_services", arguments: {} } },
    { auth: "" }
  );
  const callBody = await call.json();
  assert.equal(callBody.result.isError, true);
  assert.match(callBody.result.content[0].text, /Authorization: Bearer/);
});

test("pmm_list_services queries PromQL through the Grafana proxy with caller token", async () => {
  const stub = stubFetch(async req => {
    assert.match(req.url, /\/graph\/api\/datasources\/proxy\/uid\/METRICS_UID\/api\/v1\/query/);
    assert.equal(req.init.headers.Authorization, "Bearer test-token");
    const query = new URL(req.url).searchParams.get("query");
    assert.equal(
      query,
      'max by (service_name, service_type, node_name, environment) (up{service_type=~"mysql|mongodb|postgresql|proxysql|haproxy"})'
    );
    return {
      body: {
        status: "success",
        data: {
          resultType: "vector",
          result: [
            { metric: { service_name: "zhiguang-mysql", service_type: "mysql", node_name: "n1" }, value: [1797778017, "1"] },
            { metric: { service_name: "down-mysql", service_type: "mysql", node_name: "n1" }, value: [1797778017, "0"] },
          ],
        },
      },
    };
  });
  try {
    const response = await rpcRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "pmm_list_services", arguments: {} },
    });
    const body = await response.json();
    assert.equal(body.result.isError, false);
    const rows = JSON.parse(body.result.content[0].text);
    assert.equal(rows.length, 2);
    const down = rows.find(row => row.service_name === "down-mysql");
    assert.equal(down.up, false);
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

test("pmm_qan_top_queries builds filtered ClickHouse SQL and returns rows", async () => {
  const stub = stubFetch(async req => {
    assert.equal(req.url, "https://pmm.test/graph/api/ds/query");
    assert.equal(req.init.method, "POST");
    assert.equal(req.init.headers.Authorization, "Bearer test-token");
    const body = JSON.parse(req.init.body);
    const sql = body.queries[0].rawSql;
    assert.match(sql, /service_name = 'finance-prod-mysql'/);
    assert.match(sql, /ORDER BY sum\(m_query_time_sum\) DESC LIMIT 3/);
    assert.match(sql, /INTERVAL 86400 SECOND/);
    return {
      body: {
        results: {
          A: {
            frames: [
              {
                schema: { fields: [{ name: "queryid" }, { name: "service_name" }, { name: "num_queries" }] },
                data: { values: [["q1"], ["finance-prod-mysql"], [42]] },
              },
            ],
          },
        },
      },
    };
  });
  try {
    const response = await rpcRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "pmm_qan_top_queries",
        arguments: { service_name: "finance-prod-mysql", hours: 24, limit: 3 },
      },
    });
    const data = JSON.parse((await response.json()).result.content[0].text);
    assert.deepEqual(data, {
      rows: [{ queryid: "q1", service_name: "finance-prod-mysql", num_queries: 42 }],
      row_count: 1,
      truncated: false,
    });
  } finally {
    stub.restore();
  }
});

test("pmm_qan_sql accepts only plain read-only SELECT/WITH statements", async () => {
  assert.equal(validateSelect("  WITH x AS (SELECT 1) SELECT * FROM x;  "), "WITH x AS (SELECT 1) SELECT * FROM x");
  assert.throws(() => validateSelect("DELETE FROM pmm.metrics"), /Only a single SELECT\/WITH/);
  assert.throws(() => validateSelect("SELECT 1; DROP TABLE x"), /Multiple statements/);
  assert.throws(() => validateSelect("SELECT * FROM `pmm`.`metrics`"), /Quoted identifiers/);
  assert.throws(() => validateSelect("SELECT * FROM file('x')"), /Keyword or function/);
  assert.throws(() => validateSelect("SELECT 1 -- comment"), /SQL comments/);

  const stub = stubFetch(async () => ({ body: { results: { A: { frames: [] } } } }));
  try {
    const bad = await rpcRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "pmm_qan_sql", arguments: { sql: "SELECT 1; DROP TABLE x" } },
    });
    assert.equal((await bad.json()).result.isError, true);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test("pmm_promql caps series and pmm_promql_range rejects too many points", async () => {
  const result = Array.from({ length: 51 }, (_, index) => ({
    metric: { service_name: `db-${index}` },
    value: [1797778017, "1"],
  }));
  const stub = stubFetch(async () => ({
    body: { status: "success", data: { resultType: "vector", result } },
  }));
  try {
    const response = await rpcRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "pmm_promql", arguments: { query: "up" } },
    });
    const data = JSON.parse((await response.json()).result.content[0].text);
    assert.equal(data.result.length, 50);
    assert.equal(data.series_total, 51);
    assert.equal(data.truncated, true);

    const badRange = await rpcRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "pmm_promql_range",
        arguments: { query: "up", start: "0", end: "10000000", step: "1s" },
      },
    });
    assert.equal((await badRange.json()).result.isError, true);
  } finally {
    stub.restore();
  }
});

test("pmm_whoami derives Viewer role from a service account token", async () => {
  const stub = stubFetch(async req => {
    if (req.url.endsWith("/graph/api/user")) {
      return { status: 404, body: { message: "user not found" } };
    }
    if (req.url.endsWith("/graph/api/access-control/user/permissions")) {
      return { body: { "annotations:create": [] } };
    }
    if (req.url.endsWith("/graph/api/org")) {
      return { body: { name: "Main Org." } };
    }
    throw new Error(`unexpected url ${req.url}`);
  });
  try {
    const response = await rpcRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "pmm_whoami", arguments: {} },
    });
    const data = JSON.parse((await response.json()).result.content[0].text);
    assert.equal(data.role, "Viewer");
    assert.equal(data.org, "Main Org.");
    assert.equal(data.write_tools_enabled, false);
    assert.equal(data.can_write_annotations, false);
  } finally {
    stub.restore();
  }
});

const toolCall = (name, args = {}, id = 1) => ({
  jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
});

function streamChunks(chunks, onCancel) {
  return new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else if (!onCancel) controller.close();
    },
    cancel() { onCancel?.(); },
  });
}

test("request limits use streamed UTF-8 bytes and reject a whole oversized batch", async () => {
  const stub = stubFetch(() => ({ body: {} }));
  try {
    const call = toolCall("pmm_promql", { query: "up" });
    const batch = await rpcRequest(Array(MAX_BATCH_ITEMS + 1).fill(call));
    assert.equal(batch.status, 413);
    assert.equal((await batch.json()).error.code, -32011);

    const encoder = new TextEncoder();
    const oversized = JSON.stringify(toolCall("pmm_promql", { query: "界".repeat(Math.ceil(MAX_REQUEST_BYTES / 3)) }));
    assert.ok(oversized.length < MAX_REQUEST_BYTES);
    const wire = encoder.encode(oversized);
    for (const length of [undefined, "10"]) {
      let cancelled = false;
      const streamed = await viaWorker("/mcp", {
        method: "POST", duplex: "half",
        headers: { Authorization: "Bearer test-token", ...(length ? { "Content-Length": length } : {}) },
        body: streamChunks([wire.subarray(0, 8), wire.subarray(8)], () => { cancelled = true; }),
      });
      assert.equal(streamed.status, 413);
      assert.equal((await streamed.json()).error.code, -32010);
      assert.equal(cancelled, true);
    }
    assert.equal(stub.calls.length, 0);
    const pings = Array.from({ length: MAX_BATCH_ITEMS }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" }));
    assert.deepEqual((await (await rpcRequest(pings)).json()).map(reply => reply.id), pings.map(ping => ping.id));
  } finally {
    stub.restore();
  }
});

test("tool notifications and invalid RPC versions never query upstream", async () => {
  const stub = stubFetch(() => ({ body: {} }));
  try {
    const { id, ...notification } = toolCall("pmm_promql", { query: "up" });
    const notify = await rpcRequest(notification);
    assert.equal(notify.status, 202);
    assert.equal(await notify.text(), "");
    const invalid = await rpcRequest({ ...notification, id, jsonrpc: "1.0" });
    assert.equal((await invalid.json()).error.code, -32600);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test("PMM redirects are not followed and carry no redirect details in errors", async () => {
  let cancelled = false;
  const stub = stubFetch(() => new Response(streamChunks([], () => { cancelled = true; }), {
    status: 302, headers: { Location: "https://other.test/private-marker" },
  }));
  try {
    const response = await rpcRequest(toolCall("pmm_list_services"));
    const body = await response.json();
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /未跟随/);
    assert.doesNotMatch(body.result.content[0].text, /other\.test|private-marker/);
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].init.redirect, "manual");
    assert.equal(stub.calls[0].init.headers.Authorization, "Bearer test-token");
    assert.equal(cancelled, true);
  } finally {
    stub.restore();
  }
});

test("upstream stream and aggregate MCP replies are independently capped", async () => {
  const large = "界".repeat(Math.floor(MAX_UPSTREAM_BYTES / 4));
  let cancelled = false;
  const stub = stubFetch(() => new Response(streamChunks([
    new Uint8Array(MAX_UPSTREAM_BYTES), new Uint8Array(1),
  ], () => { cancelled = true; }), { headers: { "Content-Length": "10" } }));
  try {
    const response = await rpcRequest(toolCall("pmm_promql", { query: "up" }));
    const result = (await response.json()).result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /8 MiB/);
    assert.equal(cancelled, true);
  } finally {
    stub.restore();
  }
  const success = stubFetch(() => ({ body: { status: "success", data: { value: large } } }));
  try {
    const response = await rpcRequest([toolCall("pmm_promql", { query: "up" }, 1), toolCall("pmm_promql", { query: "up" }, 2)]);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json()).error.code, -32012);
    assert.equal(success.calls.length, 2);
  } finally {
    success.restore();
  }
});

test("errors and audit never include upstream bodies or caller inputs", async () => {
  const marker = "sensitive-marker";
  const log = console.info;
  const entries = [];
  console.info = entry => entries.push(entry);
  const upstream = [
    new Response(marker, { status: 403 }),
    new Response(marker),
    new Response(JSON.stringify({ status: "error", error: marker })),
    new Response(JSON.stringify({ results: { A: { error: marker } } })),
    new Error(marker),
  ];
  const stub = stubFetch(() => {
    const response = upstream.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  try {
    const options = { auth: `Bearer ${marker}` };
    for (const tool of ["pmm_promql", "pmm_promql", "pmm_promql", "pmm_qan_schema", "pmm_promql", marker]) {
      const response = await rpcRequest(toolCall(tool, { query: marker }), options);
      const body = await response.json();
      assert.equal(body.result.isError, true);
      assert.doesNotMatch(body.result.content[0].text, /sensitive-marker/);
    }
    const missingMethod = await rpcRequest({ jsonrpc: "2.0", id: 1, method: marker }, options);
    assert.doesNotMatch(await missingMethod.text(), /sensitive-marker/);
    assert.equal(entries.length, 6);
    assert.ok(entries.every(entry => !entry.includes(marker)));
    assert.deepEqual(JSON.parse(entries[0]), {
      service: "pmm-mcp", event: "tool_call", outcome: "upstream_http", tool: "pmm_promql", upstreamStatus: 403,
    });
    assert.deepEqual(JSON.parse(entries.at(-1)), {
      service: "pmm-mcp", event: "tool_call", outcome: "unknown_tool",
    });
  } finally {
    stub.restore();
    console.info = log;
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { validateToolArguments, validateToolSchema } from "../src/validate.js";

const openapi = JSON.parse(fs.readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
const bad = (schema, value) => assert.equal(typeof validateToolArguments(schema, value), "string");
const good = (schema, value) => assert.equal(validateToolArguments(schema, value), null);
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
function requestBody(path, method) {
  const schema = openapi.paths[path][method].requestBody.content["application/json"].schema;
  return schema.$ref ? openapi.components.schemas[schema.$ref.split("/").at(-1)] : schema;
}

// Exercise snapshot schemas, not just equivalents invented for this validator.
test("comments: int64 query ID, int32 paging, and pattern/maxLength/required in JSON body", () => {
  const path = "/api/v1/comments";
  const fields = openapi.paths[path].get.parameters;
  const query = object(Object.fromEntries(fields.map((p) => [p.name, p.schema])), fields.filter((p) => p.required).map((p) => p.name));
  const root = object({ query }, ["query"]);
  good(root, { query: { postId: Number.MAX_SAFE_INTEGER, page: 2147483647 } });
  for (const postId of [2 ** 53, -(2 ** 53), 1.5, "123", Infinity, null]) bad(root, { query: { postId } });
  bad(root, { query: { postId: 1, page: 2147483648 } });
  bad(root, { query: {} });
  bad(root, {});
  const body = { ...requestBody(path, "post"), additionalProperties: false };
  good(body, { postId: "18446744073709551615", content: "😀".repeat(1024) });
  bad(body, { postId: "not-an-id", content: "" });
  bad(body, { postId: "123", content: "😀".repeat(1025) });
  bad(body, { postId: "123" });
  // JSON Schema patterns search for a match unless explicitly anchored.
  good(body, { postId: "has1digit", content: "" });
});

test("snapshot profile dates, patch arrays, login enums, and numeric ranges", () => {
  const birthday = requestBody("/api/v1/profile", "patch").properties.birthday;
  good(birthday, "2024-02-29");
  for (const invalid of ["1900-02-29", "2024-11-31", "2024-1-01", "2024-01-01\n"]) bad(birthday, invalid);
  const imgUrls = requestBody("/api/v1/knowposts/{id}", "patch").properties.imgUrls;
  good(imgUrls, []);
  good(imgUrls, Array(20).fill("https://example.test/image.png"));
  bad(imgUrls, Array(21).fill("https://example.test/image.png"));
  bad(imgUrls, [123]);
  const loginType = requestBody("/api/v1/auth/login", "post").properties.identifierType;
  good(loginType, "EMAIL");
  bad(loginType, "email");
  const topK = openapi.paths["/api/v1/knowposts/qa/debug"].get.parameters.find((p) => p.name === "topK").schema;
  good(topK, 1);
  good(topK, 20);
  bad(topK, 0);
  bad(topK, 21);
  good({ type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 }, 0.5);
  bad({ type: "number", exclusiveMinimum: 0 }, 0);
});

test("closed objects only check own properties and never disclose keys or values", () => {
  const schema = object({ path: object({ id: { type: "integer" } }, ["id"]) });
  const unknown = JSON.parse('{"path":{"id":7,"__proto__":{"private-key":"secret-token"}}}');
  const error = validateToolArguments(schema, unknown);
  assert.equal(error, "An unknown tool argument was provided.");
  assert.equal(validateToolArguments(schema, { path: { id: "secret-token" } }), "Tool argument has an invalid type.");
  assert.equal(validateToolArguments(object({}, ["constructor"]), {}), "A required tool argument is missing.");
  bad(schema, Object.create({ path: { id: 7 } }));
  good({ type: "object", additionalProperties: { type: "boolean" } }, { extra: false });
  bad({ type: "object", additionalProperties: { type: "boolean" } }, { extra: 1 });
  bad({ type: "object", maxProperties: 1 }, { a: 1, b: 2 });
});

test("nullable, combinators, and boolean schemas retain their constraints", () => {
  const schema = { anyOf: [{ type: "string", minLength: 2 }, { type: "null" }] };
  good(schema, null);
  good(schema, "ab");
  bad(schema, "a");
  good({ type: ["null", "boolean"] }, false);
  good({ allOf: [{ type: "string" }, { minLength: 1 }] }, "x");
  bad({ allOf: [{ type: "string" }, { minLength: 1 }] }, "");
  bad({ oneOf: [{ type: "number" }, { type: "integer" }] }, 1);
  good({ oneOf: [{ type: "number" }, { type: "integer" }] }, 0.1);
  bad({ not: { const: "deny" } }, "deny");
  good({ items: false }, []);
  bad({ items: false }, [1]);
  bad(false, null);
});

test("explicit date-time and byte formats", () => {
  const timestamp = { type: "string", format: "date-time" };
  good(timestamp, "2024-02-29T12:34:56.123+08:00");
  good(timestamp, "2024-02-29t00:00:00z");
  for (const invalid of ["2023-02-29T12:34:56Z", "2024-02-29T24:00:00Z", "2024-02-29T12:34:56", "2024-02-29T12:34:56Z\n"]) bad(timestamp, invalid);
  const bytes = { type: "string", format: "byte" };
  for (const valid of ["", "AQID", "AQI=", "AQ=="]) good(bytes, valid);
  for (const invalid of ["AQ=", "A=Q=", "AQ_-", "AQ\n="]) bad(bytes, invalid);
});

test("schema checks fail closed, even on absent fields and unused alternatives", () => {
  const unsafe = [
    object({ optional: { type: "string", pattern: "^(a+)+$" } }),
    { anyOf: [true, { $ref: "#/unresolved" }] },
    { not: { multipleOf: 2 } },
    { type: "string", format: "binary" },
    { type: "integer", exclusiveMinimum: true },
    { required: ["field", "field"] },
    { type: "array", items: [{ type: "string" }] },
    { enum: [{ x: 1 }] },
  ];
  for (const schema of unsafe) {
    assert.equal(typeof validateToolSchema(schema), "string");
    bad(schema, {});
  }
  assert.equal(validateToolSchema({ type: "string", title: "informative", default: "value", examples: ["value"] }), null);
});

test("value, depth, size, and validation work limits cannot be bypassed", () => {
  let nested = null;
  for (let i = 0; i < 64; i++) nested = [nested];
  bad(true, nested);
  bad(true, Array(5000).fill(null));
  bad(true, "x".repeat(65537));
  bad(true, { id: 2 ** 53 });
  bad(true, { bogus: Infinity });
  bad(true, undefined);
  const cyclic = {};
  cyclic.self = cyclic;
  bad(true, cyclic);
  const pattern = { type: "string", pattern: "\\d+" };
  bad(pattern, "a".repeat(4097));
  bad({ not: pattern }, "a".repeat(4097));
  bad({ anyOf: [pattern, true] }, "a".repeat(4097));
  const value = Array(512).fill(0);
  const branch = { allOf: Array.from({ length: 65 }, () => ({ items: true })) };
  bad({ not: { allOf: [branch, false] } }, value);
});

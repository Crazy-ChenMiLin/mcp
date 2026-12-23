import { FRIENDLY } from "./discovery.js";

const CATALOG = /*__CATALOG__*/ [];

export const TOOLS = [
  ...FRIENDLY.map((tool) => ({
    ...tool,
    inputSchema: { ...tool.inputSchema, additionalProperties: false },
    toolset: "discovery", access: "public", method: "GET",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  })),
  ...CATALOG,
];
export const TOOL_CATALOG = TOOLS.map(({ request, pathParams, ...descriptor }) => descriptor);
export const TOOL_MAP = new Map(TOOLS.map((tool) => [tool.name, tool]));

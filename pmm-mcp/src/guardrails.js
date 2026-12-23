export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_BATCH_ITEMS = 8;
export const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const encoder = new TextEncoder();
export const byteLength = text => encoder.encode(text).byteLength;

export class BodyLimitError extends Error {}

export function boundedJson(value, limit) {
  const body = JSON.stringify(value);
  // UTF-8 is at least as long as the UTF-16 code-unit count for JS strings.
  if (body.length > limit) throw new BodyLimitError();
  const bytes = byteLength(body);
  if (bytes > limit) throw new BodyLimitError();
  return { body, bytes };
}

// Do not wait for stream cancellation: the peer may stall or the body may be teed.
function cancel(streamOrReader) {
  void streamOrReader.cancel().catch(() => {});
}

export function discardBody(message) {
  if (message.body) cancel(message.body);
}

export async function readBoundedText(message, limit) {
  const declaredLength = message.headers.get("content-length");
  if (declaredLength && /^\d+$/.test(declaredLength) && Number(declaredLength) > limit) {
    discardBody(message);
    throw new BodyLimitError();
  }
  if (!message.body) return "";

  const reader = message.body.getReader();
  let buffer = new Uint8Array(0);
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const nextBytes = bytes + value.byteLength;
      if (nextBytes > limit) {
        cancel(reader);
        throw new BodyLimitError();
      }
      if (nextBytes > buffer.byteLength) {
        const grown = new Uint8Array(Math.min(limit, Math.max(nextBytes, buffer.byteLength * 2, 4096)));
        grown.set(buffer);
        buffer = grown;
      }
      buffer.set(value, bytes);
      bytes = nextBytes;
    }
    return new TextDecoder().decode(buffer.subarray(0, bytes));
  } finally {
    reader.releaseLock();
  }
}

export class PmmError extends Error {
  // Only supply messages written in this codebase, never upstream or JS exception text.
  constructor(message, status = 0, category = "invalid_input") {
    super(message);
    this.name = "PmmError";
    this.status = status;
    this.category = category;
  }
}

export function audit(event, outcome, { tool, upstreamStatus } = {}) {
  // Call sites only supply static event/outcome values and registry-resolved tool names.
  // No RPC IDs, arguments, tokens, URLs, headers, error details, or upstream bodies.
  console.info(JSON.stringify({ service: "pmm-mcp", event, outcome, tool, upstreamStatus }));
}

export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_RESPONSE_ROWS = 100;
export const MAX_BATCH = 8;

export class PayloadLimitError extends Error {}

export async function boundedText(message, limit) {
  if (!message.body) return "";
  const reader = message.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new PayloadLimitError();
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function enforceResponseBudget(body, contentType) {
  const declaredJson = /\b(?:application\/json|[\w.+-]+\+json)\b/i.test(contentType);
  if (!body || (!declaredJson && !/^\s*[[{]/.test(body))) return;
  let parsed;
  try { parsed = JSON.parse(body); }
  catch (error) {
    if (declaredJson) throw error;
    return;
  }
  const stack = [parsed];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item) && item.length > MAX_RESPONSE_ROWS) throw new PayloadLimitError();
    for (const child of Object.values(item)) if (child && typeof child === "object") stack.push(child);
  }
}

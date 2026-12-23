// Worker-local JSON Schema subset for the trusted, normalized tool catalog.
// Keep this module import-free: the build inlines it with the ESM exports removed.
const toolArgumentValidator = (() => {
  const BAD_SCHEMA = "Unsupported or invalid tool argument schema.";
  const LIMIT = "Tool arguments exceed validation limits.";
  const DEPTH = 24;
  const NODES = 4096;
  const STRING = 65536; // UTF-16 code units, independent of JSON Schema's code point lengths.
  const TEXT = 131072;
  const PATTERN_STRING = 4096;
  const WORK = 32768;
  const owns = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const record = (v) => {
    if (v === null || typeof v !== "object") return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  };
  const countLimit = (v) => Number.isSafeInteger(v) && v >= 0;
  const scalar = (v) => v === null || typeof v === "boolean" || typeof v === "string" || Number.isFinite(v);
  const types = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);
  const annotations = new Set(["title", "description", "default", "examples", "$comment"]);
  const counts = new Set(["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]);
  const bounds = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);
  const formats = new Set(["int32", "int64", "date", "date-time", "byte"]);
  const groups = ["allOf", "anyOf", "oneOf"];

  // Do not compile arbitrary patterns. New OpenAPI patterns require an explicit review.
  const patterns = new Map([
    "bug|feature|other", "\\d+", "^\\d+$", "^(?:\\d+)$",
    "^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$", "^gold-\\d{3}$", "^t2-[a-z0-9-]+-v\\d+$",
    "(?:[Mm][Aa][Ll][Ee]|[Ff][Ee][Mm][Aa][Ll][Ee]|[Oo][Tt][Hh][Ee][Rr]|[Uu][Nn][Kk][Nn][Oo][Ww][Nn])",
    "^[a-zA-Z0-9_]{4,32}$", "ON_SALE|OFF_SALE", "all|free|paid",
  ].map((source) => [source, new RegExp(source, "u")]));

  function nonempty(xs, accept) {
    if (!Array.isArray(xs) || xs.length === 0 || xs.length > NODES) return false;
    for (const x of xs) if (!accept(x)) return false;
    return true;
  }
  const unique = (xs, accept) => nonempty(xs, accept) && new Set(xs).size === xs.length;

  function checkSchema(schema) {
    let remaining = NODES;
    function visit(s, depth) {
      if (--remaining < 0 || depth > DEPTH) return false;
      if (typeof s === "boolean") return true;
      if (!record(s)) return false;
      const child = (v) => visit(v, depth + 1);
      for (const [key, v] of Object.entries(s)) {
        if (annotations.has(key)) continue;
        if (counts.has(key)) { if (countLimit(v)) continue; }
        else if (bounds.has(key)) { if (Number.isFinite(v)) continue; }
        else if (groups.includes(key)) { if (nonempty(v, child)) continue; }
        else switch (key) {
          case "type": if (types.has(v) || unique(v, (t) => types.has(t))) continue; break;
          case "properties": if (record(v) && Object.values(v).every(child)) continue; break;
          case "required": if (Array.isArray(v) && (v.length === 0 || unique(v, (k) => typeof k === "string"))) continue; break;
          case "items": case "additionalProperties": case "not": if (child(v)) continue; break;
          case "enum": if (unique(v, scalar)) continue; break;
          case "const": if (scalar(v)) continue; break;
          case "format": if (formats.has(v)) continue; break;
          case "pattern": if (patterns.has(v)) continue; break;
        }
        return false;
      }
      return true;
    }
    return visit(schema, 0) ? null : BAD_SCHEMA;
  }

  function checkJson(value) {
    let nodes = NODES;
    let text = TEXT;
    function checkText(s) {
      text -= s.length;
      return s.length > STRING || text < 0 ? LIMIT : null;
    }
    function visit(v, depth) {
      if (--nodes < 0 || depth > DEPTH) return LIMIT;
      if (v === null || typeof v === "boolean") return null;
      if (typeof v === "number") {
        return !Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))
          ? "Tool arguments require finite, safely representable numbers." : null;
      }
      if (typeof v === "string") return checkText(v);
      if (Array.isArray(v)) {
        if (v.length > nodes) return LIMIT;
        for (let i = 0; i < v.length; i++) {
          const error = visit(v[i], depth + 1);
          if (error) return error;
        }
        return null;
      }
      if (!record(v)) return "Tool arguments must contain only JSON values.";
      for (const key in v) {
        if (!owns(v, key)) continue;
        const error = checkText(key) || visit(v[key], depth + 1);
        if (error) return error;
      }
      return null;
    }
    return visit(value, 0);
  }

  function hasType(v, type) {
    switch (type) {
      case "object": return record(v);
      case "array": return Array.isArray(v);
      case "null": return v === null;
      case "integer": return Number.isSafeInteger(v);
      default: return typeof v === type;
    }
  }

  function validDate(s) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(s);
    if (!match) return false;
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
  }

  function validStringFormat(v, format) {
    switch (format) {
      case "date": return validDate(v);
      case "date-time": // Calendar-checked RFC 3339 timestamp; leap seconds are not accepted.
        return /^[\d-]{10}[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.test(v)
          && validDate(v.slice(0, 10));
      case "byte": { // Standard padded base64 (not base64url).
        if (v.length % 4 !== 0) return false;
        const pad = v.indexOf("=");
        if (pad < 0) return !/[^A-Za-z0-9+/]/u.test(v);
        return (v.length - pad === 1 || (v.length - pad === 2 && v[pad + 1] === "="))
          && !/[^A-Za-z0-9+/]/u.test(v.slice(0, pad));
      }
      default: return true; // Numeric formats do not apply to strings.
    }
  }

  function checkValue(schema, value) {
    let work = WORK;
    let hardError;
    function spend(cost) {
      work -= cost;
      if (work < 0) hardError ??= LIMIT;
      return hardError;
    }
    function visit(s, v) {
      if (hardError) return hardError;
      const cost = 1 + (s?.enum?.length ?? 0) + (s?.required?.length ?? 0)
        + (typeof v === "string" ? Math.ceil(v.length / 64) : 0)
        + (record(v) ? Object.keys(v).length : 0);
      if (spend(cost)) return hardError;
      if (s === true) return null;
      if (s === false) return "Tool argument is not permitted.";
      if (s.type !== undefined) {
        const typeOk = Array.isArray(s.type) ? s.type.some((t) => hasType(v, t)) : hasType(v, s.type);
        if (!typeOk) return "Tool argument has an invalid type.";
      }
      if ((s.enum && !s.enum.includes(v)) || (owns(s, "const") && v !== s.const)) return "Tool argument is not an allowed value.";
      if (typeof v === "number") {
        if (v < s.minimum || v > s.maximum || v <= s.exclusiveMinimum || v >= s.exclusiveMaximum) {
          return "Tool argument is outside the permitted numeric range.";
        }
        if ((s.format === "int32" && (!Number.isInteger(v) || v < -2147483648 || v > 2147483647)) ||
            (s.format === "int64" && !Number.isSafeInteger(v))) return "Tool argument has an invalid numeric format.";
      } else if (typeof v === "string") {
        if (s.minLength !== undefined || s.maxLength !== undefined) {
          let length = 0;
          for (const _ of v) length++;
          if (length < s.minLength || length > s.maxLength) return "Tool argument has an invalid string length.";
        }
        if (s.pattern !== undefined) {
          if (v.length > PATTERN_STRING) return (hardError = "Patterned tool argument exceeds validation limits.");
          if (!patterns.get(s.pattern).test(v)) return "Tool argument does not match the required pattern.";
        }
        if (s.format !== undefined && !validStringFormat(v, s.format)) return "Tool argument has an invalid string format.";
      } else if (Array.isArray(v)) {
        if (v.length < s.minItems || v.length > s.maxItems) return "Tool argument has an invalid array length.";
        if (s.items !== undefined) {
          for (const item of v) {
            const error = visit(s.items, item);
            if (error) return error;
          }
        }
      } else if (record(v)) {
        if (s.required?.some((key) => !owns(v, key))) return "A required tool argument is missing.";
        const keys = Object.keys(v);
        if (keys.length < s.minProperties || keys.length > s.maxProperties) return "Tool argument has an invalid property count.";
        for (const key of keys) {
          const known = s.properties && owns(s.properties, key);
          const child = known ? s.properties[key] : s.additionalProperties;
          if (!known && child === false) return "An unknown tool argument was provided.";
          if (child !== undefined && child !== true) {
            const error = visit(child, v[key]);
            if (error) return error;
          }
        }
      }
      if (s.allOf) {
        for (const child of s.allOf) {
          const error = visit(child, v);
          if (error) return error;
        }
      }
      if (s.anyOf) {
        let valid = false;
        for (const child of s.anyOf) {
          valid = visit(child, v) === null;
          if (hardError) return hardError;
          if (valid) break;
        }
        if (!valid) return "Tool argument does not satisfy the schema alternatives.";
      }
      if (s.oneOf) {
        let valid = 0;
        for (const child of s.oneOf) {
          const error = visit(child, v);
          if (hardError) return hardError;
          if (error === null && ++valid > 1) break;
        }
        if (valid !== 1) return "Tool argument does not satisfy exactly one schema alternative.";
      }
      if (s.not !== undefined && visit(s.not, v) === null) return "Tool argument matches an excluded schema.";
      return null;
    }
    const error = visit(schema, value);
    return hardError || error;
  }

  return { checkSchema, checkJson, checkValue };
})();

export function validateToolSchema(schema) {
  return toolArgumentValidator.checkSchema(schema);
}

export function validateToolArguments(schema, value) {
  return validateToolSchema(schema) || toolArgumentValidator.checkJson(value) || toolArgumentValidator.checkValue(schema, value);
}

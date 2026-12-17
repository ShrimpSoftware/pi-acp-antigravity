export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean | Record<string, unknown>;
  [key: string]: unknown;
}

export type SchemaProjectionResult =
  | { ok: true; schema: JsonSchemaObject }
  | { ok: false; reason: string };

const STRIP_KEYS = new Set(["$schema", "$id", "$defs", "definitions", "examples", "default"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeNode(node: unknown, depth = 0): unknown {
  if (depth > 12) return { type: "object" };
  if (Array.isArray(node)) return node.map((item) => sanitizeNode(item, depth + 1));
  if (!isRecord(node)) return node;

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node)) {
    if (STRIP_KEYS.has(key)) continue;
    if (key.startsWith("~")) continue; // strip TypeBox / standard-schema internal symbols
    if (val === undefined) continue;
    if (key === "properties" && isRecord(val)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(val)) {
        props[propName] = sanitizeNode(propSchema, depth + 1);
      }
      out.properties = props;
    } else if (key === "items") {
      out.items = sanitizeNode(val, depth + 1);
    } else if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(val)) {
      out[key] = val.map((branch) => sanitizeNode(branch, depth + 1));
    } else if (key === "additionalProperties") {
      out.additionalProperties = typeof val === "boolean" ? val : sanitizeNode(val, depth + 1);
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Projects a Pi/TypeBox/pi-schema tool parameter schema into a clean MCP-compatible
 * JSON Schema object (`type: "object"`).
 */
export function projectToolSchema(rawSchema: unknown): SchemaProjectionResult {
  if (!rawSchema) {
    return { ok: true, schema: { type: "object", properties: {} } };
  }
  if (!isRecord(rawSchema)) {
    return { ok: false, reason: "parameter schema is not an object" };
  }

  let cloned: unknown;
  try {
    cloned = JSON.parse(JSON.stringify(rawSchema));
  } catch {
    return { ok: false, reason: "parameter schema is not JSON-serializable" };
  }

  const sanitized = sanitizeNode(cloned);
  if (!isRecord(sanitized)) {
    return { ok: false, reason: "sanitized schema is not an object" };
  }

  // Handle union root schemas (e.g. `pi_eval` which has anyOf of object variants)
  if ((Array.isArray(sanitized.anyOf) || Array.isArray(sanitized.oneOf)) && !sanitized.properties) {
    const variants = (sanitized.anyOf ?? sanitized.oneOf) as unknown[];
    const mergedProps: Record<string, unknown> = {};
    for (const v of variants) {
      if (isRecord(v) && isRecord(v.properties)) {
        for (const [k, propSchema] of Object.entries(v.properties)) {
          if (!(k in mergedProps)) mergedProps[k] = propSchema;
        }
      }
    }
    return {
      ok: true,
      schema: {
        type: "object",
        properties: mergedProps,
        additionalProperties: true,
      },
    };
  }

  if (sanitized.type && sanitized.type !== "object") {
    return { ok: false, reason: `root schema type "${String(sanitized.type)}" is not object` };
  }

  const properties = isRecord(sanitized.properties) ? sanitized.properties : {};
  const required = Array.isArray(sanitized.required)
    ? sanitized.required.filter((k): k is string => typeof k === "string")
    : undefined;

  return {
    ok: true,
    schema: {
      ...sanitized,
      type: "object",
      properties,
      ...(required && required.length > 0 ? { required } : {}),
    },
  };
}

export interface ValidationIssue {
  path: string;
  message: string;
}

function checkType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return true;
  }
}

function validateNode(schema: unknown, value: unknown, ptr: string, issues: ValidationIssue[], depth = 0): void {
  if (depth > 10 || issues.length >= 6 || !isRecord(schema)) return;

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    for (const branch of schema.anyOf) {
      const sub: ValidationIssue[] = [];
      validateNode(branch, value, ptr, sub, depth + 1);
      if (sub.length === 0) return;
    }
    issues.push({ path: ptr || "/", message: "does not match any allowed schema variant" });
    return;
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      const sub: ValidationIssue[] = [];
      validateNode(branch, value, ptr, sub, depth + 1);
      if (sub.length === 0) matches += 1;
    }
    if (matches === 0) {
      issues.push({ path: ptr || "/", message: "does not match any allowed schema variant" });
    }
    return;
  }

  if (schema.const !== undefined && value !== schema.const) {
    issues.push({ path: ptr || "/", message: `must equal ${JSON.stringify(schema.const)}` });
    return;
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (!schema.enum.some((item) => Object.is(item, value))) {
      issues.push({
        path: ptr || "/",
        message: `must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`,
      });
      return;
    }
  }

  if (typeof schema.type === "string") {
    if (!checkType(value, schema.type)) {
      issues.push({ path: ptr || "/", message: `expected ${schema.type}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}` });
      return;
    }
  } else if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t): t is string => typeof t === "string");
    if (types.length > 0 && !types.some((t) => checkType(value, t))) {
      issues.push({ path: ptr || "/", message: `expected one of ${types.join("|")}` });
      return;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      issues.push({ path: ptr || "/", message: `length must be >= ${schema.minLength}` });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      issues.push({ path: ptr || "/", message: `length must be <= ${schema.maxLength}` });
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issues.push({ path: ptr || "/", message: `must be >= ${schema.minimum}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issues.push({ path: ptr || "/", message: `must be <= ${schema.maximum}` });
    }
  }

  if (Array.isArray(value) && schema.items !== undefined) {
    for (let i = 0; i < value.length && issues.length < 6; i++) {
      validateNode(schema.items, value[i], `${ptr}/${i}`, issues, depth + 1);
    }
  }

  if (isRecord(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !(reqKey in value)) {
          issues.push({ path: `${ptr}/${reqKey}`, message: "is required" });
        }
      }
    }
    const props = isRecord(schema.properties) ? schema.properties : undefined;
    for (const [k, v] of Object.entries(value)) {
      if (issues.length >= 6) break;
      if (props && k in props) {
        validateNode(props[k], v, `${ptr}/${k}`, issues, depth + 1);
      } else if (schema.additionalProperties === false) {
        issues.push({ path: `${ptr}/${k}`, message: "additional property is not allowed" });
      }
    }
  }
}

export function validateToolArgs(schema: unknown, args: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  validateNode(schema, args, "", issues);
  return issues;
}

export function formatCompactSchema(schema: unknown, depth = 0): string {
  if (depth > 4) return "...";
  if (!isRecord(schema)) return "unknown";
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join("|");
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return schema.anyOf.map((b) => formatCompactSchema(b, depth + 1)).join(" | ");
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return schema.oneOf.map((b) => formatCompactSchema(b, depth + 1)).join(" | ");
  }
  if (schema.type === "array") {
    const inner = schema.items ? formatCompactSchema(schema.items, depth + 1) : "unknown";
    return inner.includes("|") ? `(${inner})[]` : `${inner}[]`;
  }
  if (schema.type === "object" && isRecord(schema.properties)) {
    const req = new Set(
      Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : [],
    );
    const fields = Object.entries(schema.properties)
      .slice(0, 20)
      .map(([k, v]) => `${k}${req.has(k) ? "" : "?"}: ${formatCompactSchema(v, depth + 1)}`);
    return `{ ${fields.join(", ")} }`;
  }
  if (Array.isArray(schema.type)) return schema.type.join("|");
  return typeof schema.type === "string" ? schema.type : "unknown";
}

export function formatValidationError(
  mcpToolName: string,
  schema: unknown,
  issues: readonly ValidationIssue[],
): string {
  const details = issues.map((i) => `${i.path}: ${i.message}`).join("; ");
  let expected = formatCompactSchema(schema);
  if (expected.length > 500) expected = `${expected.slice(0, 497)}...`;
  return `Invalid arguments for ${mcpToolName} (${details}). Expected: ${expected}`;
}

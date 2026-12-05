// Strict JSON Schema conversion (SPEC §4.3 "Strict schemas", §6 `strict_schema`).
// MUST NOT import "openai".
//
// SubQ's strict mode needs: root `type: "object"`, `additionalProperties: false` on every object,
// and every property listed in `required`. Optional properties become required but nullable,
// e.g. `type: ["string", "null"]`.

import { SubqGuardError } from "../errors";
import { isObject, type Guard, type Json } from "./content";

/**
 * Return a strict-mode copy of a JSON Schema. The input is never mutated.
 * Throws SubqGuardError (code `strict_schema`) when the root is not an object schema.
 */
export function toStrictSchema(schema: unknown): unknown {
  if (!isObject(schema)) {
    throw new SubqGuardError('strict_schema: a strict schema must be a JSON Schema object with type: "object" at the root.', {
      code: "strict_schema",
      endpoint: "local",
    });
  }
  const root = clone(schema);
  // A root with properties but no type is clearly meant to be an object.
  if (root.type === undefined && isObject(root.properties)) root.type = "object";
  if (root.type !== "object") {
    throw new SubqGuardError(
      `strict_schema: the root of a strict schema must be type: "object" (got ${JSON.stringify(root.type ?? null)}). Wrap the value in an object property.`,
      { code: "strict_schema", endpoint: "local" },
    );
  }
  strictify(root);
  return root;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function hasType(s: Json, t: string): boolean {
  return s.type === t || (Array.isArray(s.type) && s.type.includes(t));
}

/** Walk a schema in place (it is already our own copy). */
function strictify(s: Json): void {
  if (hasType(s, "object") || isObject(s.properties)) {
    const props = isObject(s.properties) ? s.properties : undefined;
    s.additionalProperties = false;
    if (props) {
      const required = new Set(Array.isArray(s.required) ? (s.required as unknown[]).filter((x): x is string => typeof x === "string") : []);
      for (const [name, sub] of Object.entries(props)) {
        if (!isObject(sub)) continue;
        strictify(sub);
        if (!required.has(name)) {
          props[name] = makeNullable(sub);
          required.add(name);
        }
      }
      s.required = Object.keys(props);
    }
  }

  // Arrays
  if (isObject(s.items)) strictify(s.items);
  else if (Array.isArray(s.items)) for (const it of s.items) if (isObject(it)) strictify(it);
  if (Array.isArray(s.prefixItems)) for (const it of s.prefixItems) if (isObject(it)) strictify(it);

  // Combinators and definitions
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const list = s[key];
    if (Array.isArray(list)) for (const it of list) if (isObject(it)) strictify(it);
  }
  for (const key of ["$defs", "definitions"] as const) {
    const defs = s[key];
    if (isObject(defs)) for (const it of Object.values(defs)) if (isObject(it)) strictify(it);
  }
}

/** Make a property schema accept null, keeping its meaning otherwise. */
function makeNullable(s: Json): Json {
  if (typeof s.type === "string") {
    if (s.type !== "null") s.type = [s.type, "null"];
  } else if (Array.isArray(s.type)) {
    if (!s.type.includes("null")) s.type = [...s.type, "null"];
  } else if (Array.isArray(s.anyOf)) {
    if (!s.anyOf.some((x) => isObject(x) && x.type === "null")) s.anyOf = [...s.anyOf, { type: "null" }];
    return s;
  } else {
    // $ref, const, enum-only or untyped schemas: wrap them.
    return { anyOf: [s, { type: "null" }] };
  }
  if (Array.isArray(s.enum) && !s.enum.includes(null)) s.enum = [...s.enum, null];
  return s;
}

/**
 * Guard helper: make `holder[key]` strict. Warns (or throws in strict mode) only when the
 * schema actually changed. A non-object root always throws.
 */
export function applyStrictSchema(guard: Guard, holder: Json, key: string, param: string): void {
  const before = holder[key];
  if (before === undefined || before === null) return;
  let after: unknown;
  try {
    after = toStrictSchema(before);
  } catch (err) {
    const msg = err instanceof Error ? err.message.replace(/^strict_schema: /, "") : String(err);
    return guard.fail("strict_schema", msg, param, err);
  }
  if (JSON.stringify(after) === JSON.stringify(before)) return;
  guard.fix({
    code: "strict_schema",
    message:
      "SubQ strict schemas need additionalProperties: false on every object and every property in required; optional properties were made required with a null type.",
    param,
    from: before,
    to: after,
  });
  holder[key] = after;
}

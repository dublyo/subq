// `metadata_shape` guard (SPEC §4.3 "Metadata", §6.1, §6.2).
// MUST NOT import "openai".
//
// SubQ accepts at most 16 string pairs, keys up to 64 characters and values up to 512.
// Numbers and booleans are coerced to strings by the server; objects, arrays and null values
// return 400 validation_error. `null` or `{}` for the whole field means "no metadata".

import { isObject, type Guard, type Json } from "./content";

export const METADATA_MAX_KEYS = 16;
export const METADATA_MAX_KEY_LENGTH = 64;
export const METADATA_MAX_VALUE_LENGTH = 512;

/** Fix `body.metadata` in place (on the guards' own copy of the body). */
export function guardMetadata(guard: Guard, body: Json, param = "metadata"): void {
  const meta = body.metadata;
  if (meta === undefined || meta === null) return;
  if (!isObject(meta)) {
    guard.fail("metadata_shape", `metadata must be an object of string pairs (or null), got ${Array.isArray(meta) ? "an array" : typeof meta}.`, param);
  }

  const out: Record<string, string> = {};
  const changed: string[] = [];
  for (const [key, value] of Object.entries(meta)) {
    if (value === null || value === undefined) {
      changed.push(`dropped null "${key}"`);
      continue;
    }
    let str: string;
    if (typeof value === "string") str = value;
    else if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      // The server coerces these itself, so this is not a behaviour change and not worth a warning.
      str = String(value);
    } else {
      str = JSON.stringify(value);
      changed.push(`JSON-stringified "${key}"`);
    }
    if (key.length > METADATA_MAX_KEY_LENGTH) {
      guard.fail("metadata_shape", `metadata key "${key.slice(0, 40)}…" is ${key.length} characters; the limit is ${METADATA_MAX_KEY_LENGTH}.`, `${param}.${key}`);
    }
    if (str.length > METADATA_MAX_VALUE_LENGTH) {
      guard.fail(
        "metadata_shape",
        `metadata value for "${key}" is ${str.length} characters${typeof value === "string" ? "" : " once stringified"}; the limit is ${METADATA_MAX_VALUE_LENGTH}.`,
        `${param}.${key}`,
      );
    }
    out[key] = str;
  }
  const keyCount = Object.keys(out).length;
  if (keyCount > METADATA_MAX_KEYS) {
    guard.fail("metadata_shape", `metadata has ${keyCount} keys; the limit is ${METADATA_MAX_KEYS}.`, param);
  }

  if (changed.length > 0) {
    guard.fix({
      code: "metadata_shape",
      message: `SubQ metadata values must be strings: ${changed.join(", ")}.`,
      param,
      from: meta,
      to: out,
    });
  }
  body.metadata = out;
}

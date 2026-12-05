import { describe, expect, it } from "vitest";
import { toStrictSchema } from "../../src/guards";
import { SubqGuardError } from "../../src/errors";

describe("toStrictSchema", () => {
  it("adds additionalProperties: false and makes optional properties required and nullable", () => {
    const input = {
      type: "object",
      properties: {
        name: { type: "string" },
        age: { type: "integer" },
        kind: { type: "string", enum: ["a", "b"] },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["name"],
    };
    expect(toStrictSchema(input)).toEqual({
      type: "object",
      properties: {
        name: { type: "string" },
        age: { type: ["integer", "null"] },
        kind: { type: ["string", "null"], enum: ["a", "b", null] },
        tags: { type: ["array", "null"], items: { type: "string" } },
      },
      required: ["name", "age", "kind", "tags"],
      additionalProperties: false,
    });
  });

  it("never mutates its input", () => {
    const input = { type: "object", properties: { a: { type: "string" } } };
    const copy = structuredClone(input);
    toStrictSchema(input);
    expect(input).toEqual(copy);
  });

  it("walks nested objects, array items, combinators and $defs", () => {
    const out = toStrictSchema({
      type: "object",
      properties: {
        address: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        items: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } },
        either: { anyOf: [{ type: "object", properties: { x: { type: "number" } } }, { type: "string" }] },
        ref: { $ref: "#/$defs/Thing" },
      },
      required: ["address", "items", "either", "ref"],
      $defs: { Thing: { type: "object", properties: { v: { type: "boolean" } } } },
    }) as Record<string, any>;
    expect(out.properties.address).toEqual({ type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false });
    expect(out.properties.items.items).toEqual({ type: "object", properties: { id: { type: ["string", "null"] } }, required: ["id"], additionalProperties: false });
    expect(out.properties.either.anyOf[0]).toEqual({ type: "object", properties: { x: { type: ["number", "null"] } }, required: ["x"], additionalProperties: false });
    expect(out.$defs.Thing).toEqual({ type: "object", properties: { v: { type: ["boolean", "null"] } }, required: ["v"], additionalProperties: false });
    expect(out.properties.ref).toEqual({ $ref: "#/$defs/Thing" });
  });

  it("wraps optional $ref properties and extends optional anyOf with null", () => {
    const out = toStrictSchema({
      type: "object",
      properties: {
        ref: { $ref: "#/$defs/T" },
        u: { anyOf: [{ type: "string" }, { type: "number" }] },
        already: { type: ["string", "null"] },
      },
      $defs: { T: { type: "string" } },
    }) as Record<string, any>;
    expect(out.properties.ref).toEqual({ anyOf: [{ $ref: "#/$defs/T" }, { type: "null" }] });
    expect(out.properties.u).toEqual({ anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }] });
    expect(out.properties.already).toEqual({ type: ["string", "null"] });
    expect(out.required).toEqual(["ref", "u", "already"]);
  });

  it("sets additionalProperties false even when it was true or a schema", () => {
    expect(toStrictSchema({ type: "object", properties: {}, additionalProperties: true })).toEqual({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    });
    expect(toStrictSchema({ type: "object", additionalProperties: { type: "string" } })).toEqual({ type: "object", additionalProperties: false });
  });

  it("is idempotent on an already strict schema", () => {
    const strict = { type: "object", properties: { a: { type: ["string", "null"] } }, required: ["a"], additionalProperties: false };
    expect(toStrictSchema(strict)).toEqual(strict);
    expect(toStrictSchema(toStrictSchema({ type: "object", properties: { a: { type: "string" } } }))).toEqual(strict);
  });

  it("adds type: object to a root that only has properties", () => {
    expect(toStrictSchema({ properties: { a: { type: "string" } }, required: ["a"] })).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
      additionalProperties: false,
    });
  });

  it("throws SubqGuardError(strict_schema) when the root isn't an object schema", () => {
    for (const bad of [{ type: "array", items: { type: "string" } }, { type: "string" }, null, "x", [1]]) {
      let err: unknown;
      try {
        toStrictSchema(bad);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(SubqGuardError);
      expect((err as SubqGuardError).code).toBe("strict_schema");
    }
  });
});

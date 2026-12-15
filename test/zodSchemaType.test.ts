/**
 * zodSchemaType regression pin — 2026-12-15 (FI-002).
 *
 * Failure class: serve.ts projected each tool's zod shape to a JSON `type` by
 * reading `_def.typeName` (zod v3). The package runs zod 4.x, where the field
 * is `_def.type` and `typeName` is undefined — so every parameter fell through
 * to "string". Measured live on :7072 before the fix: 1146/1146 declared
 * properties across 99 tools were type "string" (arrays, numbers, booleans,
 * objects all mis-declared). Clients that trust the declared schema then send
 * a string where the runtime zod expects an array, and the call is refused.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { getZodJsonType } from "../src/interfaces/mcp/zodSchemaType.js";

test("getZodJsonType: primitives and containers map to their JSON type", () => {
  assert.equal(getZodJsonType(z.string()), "string");
  assert.equal(getZodJsonType(z.number()), "number");
  assert.equal(getZodJsonType(z.boolean()), "boolean");
  assert.equal(getZodJsonType(z.array(z.string())), "array");
  assert.equal(getZodJsonType(z.object({ a: z.string() })), "object");
  assert.equal(getZodJsonType(z.record(z.string(), z.any())), "object");
});

test("getZodJsonType: wrappers (optional/default/nullable) see through to the inner type", () => {
  assert.equal(getZodJsonType(z.array(z.string()).optional()), "array");
  assert.equal(getZodJsonType(z.number().default(5)), "number");
  assert.equal(getZodJsonType(z.boolean().optional().default(false)), "boolean");
  assert.equal(getZodJsonType(z.array(z.number()).nullable()), "array");
});

test("getZodJsonType: enums and literals stay string; unknown/missing falls back to string", () => {
  assert.equal(getZodJsonType(z.enum(["PROCEED", "HOLD"]).default("PROCEED")), "string");
  assert.equal(getZodJsonType(z.literal("x")), "string");
  assert.equal(getZodJsonType(undefined), "string");
  assert.equal(getZodJsonType(z.any()), "string");
});

test("forge_receipt_draft evidence (z.array(z.string())) is declared array, not string", () => {
  const shape = {
    action_details: z.string(),
    evidence: z.array(z.string()),
    verdict: z.enum(["PROCEED", "HOLD", "VOID", "SABAR"]).default("PROCEED"),
  };
  assert.equal(getZodJsonType(shape.evidence), "array");
  assert.equal(getZodJsonType(shape.action_details), "string");
  assert.equal(getZodJsonType(shape.verdict), "string");
});

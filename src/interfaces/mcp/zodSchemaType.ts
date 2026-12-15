/**
 * Map a zod schema to the JSON-schema `type` A-FORGE advertises over tools/list.
 *
 * zod v3 stores the kind in `_def.typeName` ("ZodArray"); zod v4 stores it in
 * `_def.type` ("array") and has no `typeName`. The package runs zod 4.x, so
 * reading only `typeName` collapsed every parameter to "string" (2026-12-15:
 * 1146/1146 declared properties across 99 live tools). Read both generations.
 *
 * Wrappers (optional / default / nullable / readonly …) are unwrapped through
 * `_def.innerType` (v4 also exposes `_def.in` for pipes/transforms).
 */
export function getZodJsonType(v: any): "string" | "number" | "boolean" | "array" | "object" {
  if (!v) return "string";
  let cur = v;
  for (let i = 0; i < 16; i++) {
    const inner = cur?._def?.innerType ?? cur?._def?.in;
    if (!inner) break;
    cur = inner;
  }
  const kind = String(cur?._def?.typeName ?? cur?._def?.type ?? "").toLowerCase();
  if (kind.includes("number") || kind.includes("bigint")) return "number";
  if (kind.includes("boolean")) return "boolean";
  if (kind.includes("array")) return "array";
  if (kind.includes("object") || kind.includes("record")) return "object";
  return "string";
}

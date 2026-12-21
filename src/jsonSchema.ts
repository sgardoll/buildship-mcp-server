import { type ZodType, z } from "zod";

/**
 * Convert a Zod schema into a JSON Schema suitable for MCP `inputSchema`.
 * Keep the draft-07 dialect declaration: MCP defaults to 2020-12 when
 * `$schema` is absent. Describe the input side so fields with `.default(...)`
 * stay optional for callers, and inline reused schemas for client compatibility.
 */
export function zodToJsonSchema(schema: ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    target: "draft-07",
    io: "input",
    reused: "inline",
    cycles: "throw",
    // Zod objects strip unknown keys; keep advertising them as closed (as the
    // previous generator did) unless the schema is explicitly loose.
    override: ({ zodSchema, jsonSchema }) => {
      const def = zodSchema._zod.def;
      if (def.type === "object" && !("catchall" in def && def.catchall)) {
        jsonSchema.additionalProperties ??= false;
      }
    },
  }) as Record<string, unknown>;
}

/**
 * Content hash of a tutorial plan: hex SHA-256 over canonical JSON (object
 * keys sorted recursively), so key order never changes the hash. The plan
 * approval gate binds a human's sign-off to this value.
 */
import { createHash } from "node:crypto";

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

export function hashPlan(plan) {
  return createHash("sha256").update(JSON.stringify(canonicalize(plan))).digest("hex");
}

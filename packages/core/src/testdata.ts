import fs from "node:fs";

/** Flatten a test-data JSON file into QA_SECRET_* environment variables.
 *   accounts.admin.email        -> QA_SECRET_ADMIN_EMAIL
 *   payment.razorpay.card_number -> QA_SECRET_PAYMENT_RAZORPAY_CARD_NUMBER
 * Existing environment variables win. Values are never logged. */
export function flattenTestData(data: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (node: unknown, parts: string[]) => {
    if (node && typeof node === "object") { for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, [...parts, k]); return; }
    if (node === undefined || node === null) return;
    const keyParts = parts[0] === "accounts" ? parts.slice(1) : parts;
    out[("QA_SECRET_" + keyParts.join("_")).toUpperCase().replace(/[^A-Z0-9_]/g, "_")] = String(node);
  };
  walk(data, []);
  return out;
}

export function loadTestData(file: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!fs.existsSync(file)) return [];
  const flat = flattenTestData(JSON.parse(fs.readFileSync(file, "utf8")));
  const names: string[] = [];
  for (const [k, v] of Object.entries(flat)) if (env[k] === undefined) { env[k] = v; names.push(k); }
  return names;
}

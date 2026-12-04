import { createHash } from "node:crypto";
import type { RawFinding } from "./types.ts";

/** Strip volatile parts: paths, uuids, hex ids, line:col numbers, timestamps. */
export function normalizeException(s: string | undefined): string {
  return (s ?? "")
    .replace(/[A-Za-z]:\\[^\s)]+/g, "<path>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, "<ts>")
    .replace(/:\d+(:\d+)?/g, ":<n>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Stable across revisions: excludes commit and run id on purpose. */
export function fingerprintOf(f: Pick<RawFinding, "test_name" | "location" | "exception" | "category">): string {
  const parts = [
    f.category,
    f.test_name.toLowerCase(),
    f.location.method ?? "",
    (f.location.endpoint ?? f.location.route ?? "").toLowerCase(),
    f.location.file ?? "",
    normalizeException(f.exception),
  ];
  return createHash("sha256").update(parts.join("\u0001")).digest("hex").slice(0, 32);
}

import crypto from "node:crypto";

/**
 * Defect identity v2 (blueprint §3, spec 3.3): what makes two findings the same defect, as a structured, stored object,
 * and its SHA-256 fingerprint.
 *
 * - `rule` is the check (an axe rule, an SEO rule, an HTTP status, a test-case type).
 * - `discriminators` are the rule's own identity fields, in a fixed order: the request (method, host, path template,
 *   status), the route template, the normalized element or message. Never the wording of a title, a timestamp, a port,
 *   a count, the browser or the run: those are occurrence data.
 *
 * v2 keeps exactly the fields of v1 (triage-6), so no defect merges or splits on upgrade: every v1 fingerprint maps to
 * exactly one v2 fingerprint. A registry row created under v1 keeps its key and BUG number and is matched through its
 * legacy fingerprint until it carries the v2 one (`fingerprint_v2`).
 */
export const IDENTITY_VERSION = 2;
export interface DefectIdentity { v: 2; project: string; category: string; rule: string; discriminators: string[] }

export function identityOf(project: string, category: string, rule: string, discriminators: string[]): DefectIdentity {
  return { v: 2, project: project.replace(/^www\./, ""), category, rule, discriminators: discriminators.map((d) => String(d ?? "")) };
}
/** Canonical JSON: keys sorted at every level, so the same identity always gives the same bytes. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
/** `v2-` + the first 32 hex characters (128 bits) of SHA-256 over the canonical identity. */
export function fingerprintV2(id: DefectIdentity): string {
  return `v2-${crypto.createHash("sha256").update(canonicalJson(id)).digest("hex").slice(0, 32)}`;
}
/** The v1 (triage-6) fingerprint of the same identity: SHA-1 over the joined fields, 16 hex. Used only to find old rows. */
export function legacyFingerprint(id: DefectIdentity): string {
  return crypto.createHash("sha1").update([id.project, id.category, id.rule, ...id.discriminators].join("|")).digest("hex").slice(0, 16);
}
export const isV2 = (fp: string) => fp.startsWith("v2-");

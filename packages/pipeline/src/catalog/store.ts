import fs from "node:fs";
import path from "node:path";
import { canonical } from "@qa/core/catalog/inventory.ts";
import { catalogHash } from "@qa/core/catalog/generate.ts";
import type { Catalog, CatalogCase, Inventory } from "@qa/core/catalog/types.ts";

/** Files under <siteDir>/catalog/:
 *   inventory.latest.json, inventory-<stamp>.json   discovery results
 *   catalog.v<N>.json                              approved, immutable versions
 *   catalog.proposed.json                          waiting for approval
 *   approved.json                                  { version, catalogHash, approvedAt } */
export const catalogDir = (siteDir: string) => path.join(siteDir, "catalog");
const read = <T>(f: string): T | undefined => { try { return JSON.parse(fs.readFileSync(f, "utf8")) as T; } catch { return undefined; } };
const write = (f: string, v: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 1) + "\n"); };

export function saveInventory(siteDir: string, inv: Inventory): string {
  const stamp = inv.discoveredAt.replace(/[-:T.Z]/g, "").slice(0, 14);
  const f = path.join(catalogDir(siteDir), `inventory-${stamp}.json`);
  write(f, inv); write(path.join(catalogDir(siteDir), "inventory.latest.json"), inv);
  return f;
}
export const loadLatestInventory = (siteDir: string) => read<Inventory>(path.join(catalogDir(siteDir), "inventory.latest.json"));
export const loadPointer = (siteDir: string) => read<{ version: number; catalogHash: string; approvedAt: string }>(path.join(catalogDir(siteDir), "approved.json"));
export function loadApproved(siteDir: string): Catalog | undefined {
  const ptr = loadPointer(siteDir); if (!ptr) return undefined;
  const c = read<Catalog>(path.join(catalogDir(siteDir), `catalog.v${ptr.version}.json`));
  if (!c) throw new Error(`approved.json points to catalog v${ptr.version}, which is missing`);
  if (catalogHash(c) !== ptr.catalogHash || c.catalogHash !== ptr.catalogHash) throw new Error(`approved catalog v${ptr.version} was modified after approval (hash mismatch); regenerate and approve again`);
  return c;
}
export const loadProposed = (siteDir: string) => read<Catalog>(path.join(catalogDir(siteDir), "catalog.proposed.json"));
export const loadProposedDiff = (siteDir: string) => read<{ against: string; proposedHash: string; text: string }>(path.join(catalogDir(siteDir), "catalog.proposed.diff.json"));
export const loadClarifications = (siteDir: string) => read<{ extraSeeds?: string[]; ignorePaths?: string[]; notes?: string }>(path.join(catalogDir(siteDir), "clarifications.json")) ?? {};
export const loadCatalogFile = (f: string) => { const c = read<Catalog>(f); if (!c) throw new Error(`cannot read catalog ${f}`); if (catalogHash(c) !== c.catalogHash) throw new Error(`catalog ${f} does not match its own hash (edited by hand?)`); return c; };

/** Store a newly generated catalog. If it is identical to the approved one, nothing is written: the baseline is reused. */
export function propose(siteDir: string, c: Catalog): { status: "unchanged" | "proposed"; diff?: CatalogDiff } {
  const approved = loadApproved(siteDir);
  if (approved && approved.catalogHash === c.catalogHash) { fs.rmSync(path.join(catalogDir(siteDir), "catalog.proposed.json"), { force: true }); fs.rmSync(path.join(catalogDir(siteDir), "catalog.proposed.diff.json"), { force: true }); return { status: "unchanged" }; }
  write(path.join(catalogDir(siteDir), "catalog.proposed.json"), c);
  const diff = approved ? diffCatalogs(approved, c) : undefined;
  write(path.join(catalogDir(siteDir), "catalog.proposed.diff.json"), { against: approved ? `v${approved.version}` : "none", proposedHash: c.catalogHash, diff: diff ?? null, text: diff ? formatDiff(diff) : `first catalog: ${c.cases.length} cases` });
  return { status: "proposed", diff };
}
export function approve(siteDir: string, approvedBy: string): Catalog {
  const p = loadProposed(siteDir); if (!p) throw new Error("no proposed catalog to approve (run `catalog generate` first)");
  if (catalogHash(p) !== p.catalogHash) throw new Error("the proposed catalog was edited by hand (hash mismatch); regenerate it");
  const prev = loadPointer(siteDir);
  const version = (prev?.version ?? 0) + 1;
  const c: Catalog = { ...p, version, status: "approved" };
  write(path.join(catalogDir(siteDir), `catalog.v${version}.json`), c);
  write(path.join(catalogDir(siteDir), "approved.json"), { version, catalogHash: c.catalogHash, approvedAt: new Date().toISOString(), approvedBy });
  fs.rmSync(path.join(catalogDir(siteDir), "catalog.proposed.json"), { force: true });
  fs.rmSync(path.join(catalogDir(siteDir), "catalog.proposed.diff.json"), { force: true });
  return c;
}

export interface CatalogDiff { added: CatalogCase[]; removed: CatalogCase[]; changed: { id: string; fields: string[] }[]; configChanged: string[] }
export function diffCatalogs(a: Catalog, b: Catalog): CatalogDiff {
  const A = new Map(a.cases.map((c) => [c.id, c])), B = new Map(b.cases.map((c) => [c.id, c]));
  const keys: (keyof CatalogCase)[] = ["version", "page", "feature", "category", "severity", "weight", "mode", "preconditions", "steps", "expected", "group", "automatedBy", "dynamic"];
  const changed = [...A.keys()].filter((k) => B.has(k)).map((k) => ({ id: k, fields: keys.filter((f) => canonical(A.get(k)![f]) !== canonical(B.get(k)![f])) })).filter((x) => x.fields.length);
  const configChanged = (["routes", "api", "workflows", "retries", "allowHosts"] as const).filter((k) => canonical(a.config[k]) !== canonical(b.config[k]));
  return { added: [...B.values()].filter((c) => !A.has(c.id)), removed: [...A.values()].filter((c) => !B.has(c.id)), changed, configChanged };
}
export function formatDiff(d: CatalogDiff): string {
  const l: string[] = [];
  for (const c of d.added) l.push(`  + ${c.id}  ${c.feature}  (${c.severity})`);
  for (const c of d.removed) l.push(`  - ${c.id}  ${c.feature}`);
  for (const c of d.changed) l.push(`  ~ ${c.id}  changed: ${c.fields.join(", ")}`);
  if (d.configChanged.length) l.push(`  ~ execution config changed: ${d.configChanged.join(", ")}`);
  return l.length ? l.join("\n") : "  (no test-case differences)";
}

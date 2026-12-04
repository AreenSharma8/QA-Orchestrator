import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Category, ExecutedCheck, Finding, QaConfig } from "../types.ts";
import { WEIGHTS as CATEGORY_WEIGHTS } from "../score.ts";
import { canonical, sha } from "./inventory.ts";
import type { Catalog, CaseOutcome, CaseStatus } from "./types.ts";

/** Which executed checks belong to a case: exact name, or prefix when the pattern ends with ":". */
const matches = (pattern: string, name: string) => (pattern.endsWith(":") ? name.startsWith(pattern) : name === pattern);

export interface Capture { tc: string; file: string; tab: string }

/** Turns raw executed checks into one fixed status per catalog case.
 *  failed > flaky > inconclusive > passed; no check at all => blocked (its flow/page ran but stopped earlier) or skipped (not run). */
export function evaluateCatalog(cat: Catalog, executed: ExecutedCheck[], findings: Finding[], captures: Capture[] = []): CaseOutcome[] {
  const ran = (group: string) =>
    group.startsWith("route:") ? executed.some((e) => e.test_name === `route-load:${group.slice(6)}`)
      : group === "api" ? executed.some((e) => e.test_name.startsWith("api:"))
        : group === "security" ? executed.some((e) => e.test_name.startsWith("security-header:"))
          : executed.some((e) => e.test_name === `workflow:${group}`);
  return cat.cases.map((c) => {
    const mine = executed.filter((e) => c.automatedBy.some((p) => matches(p, e.test_name)));
    const fs_ = findings.filter((f) => c.automatedBy.some((p) => matches(p, f.test_name)) || (c.group && f.test_name === `workflow:${c.group}` && mine.some((m) => m.status === "failed")));
    const evidence = [...new Set([...fs_.flatMap((f) => f.evidence_refs), ...captures.filter((x) => x.tc === c.id).map((x) => x.file)])];
    const detail = mine.map((m) => m.detail).filter(Boolean).join("; ");
    let status: CaseStatus; let actual: string;
    if (mine.some((m) => m.status === "failed")) { status = "failed"; actual = detail || fs_.map((f) => f.summary).join("; ").slice(0, 400) || `failed: ${mine.filter((m) => m.status === "failed").map((m) => m.test_name).join(", ")}`; }
    else if (mine.some((m) => m.status === "flaky")) { status = "flaky"; actual = `result changed between attempts: ${mine.filter((m) => m.status === "flaky").map((m) => `${m.test_name} (${m.detail ?? ""})`).join("; ")}`; }
    else if (mine.some((m) => m.status === "error")) { status = "inconclusive"; actual = detail || `could not be verified: ${mine.filter((m) => m.status === "error").map((m) => m.test_name).join(", ")}`; }
    else if (mine.some((m) => m.status === "passed")) { status = "passed"; actual = detail || "As expected"; }
    else if (ran(c.group) && c.group !== "api" && c.group !== "security") { status = "blocked"; actual = blockedReason(c.group, executed, findings); }
    else { status = "skipped"; actual = c.mode === "credentialed" ? "Not run: credentialed cases need the test data (--cases all)" : c.group === "security" || c.automatedBy.some((p) => p.endsWith(":")) ? "Not applicable in this run (nothing to check)" : "Not run in this run"; }
    return { id: c.id, status, actual, evidence };
  });
}
function blockedReason(group: string, executed: ExecutedCheck[], findings: Finding[]): string {
  if (group.startsWith("route:")) { const r = executed.find((e) => e.test_name === `route-load:${group.slice(6)}`); return `Blocked: the page did not load (${r?.status ?? "?"})`; }
  const f = findings.find((x) => x.test_name === `workflow:${group}`);
  return `Blocked: an earlier step in "${group}" failed${f ? ` (${f.expected} / actual: ${f.actual})`.slice(0, 260) : ""}`;
}

export interface DeterministicScore {
  formulaVersion: string; catalogVersion: number; catalogHash: string;
  overall: number | null; provisional: boolean;
  categories: { category: Category; weight: number; score: number | null; passedWeight: number; evaluatedWeight: number; cases: number; evaluated: number }[];
  counts: Record<CaseStatus, number>;
  coverage: { evaluatedWeight: number; totalWeight: number; pct: number };
  inputsHash: string;   // catalog hash + every (case id, status): equal inputs => equal score
}

/** Score from case outcomes only. Category = 100 x passed weight / (passed + failed) weight.
 *  blocked, skipped, flaky and inconclusive cases are NOT evaluated: they lower coverage, never the score. */
export function deterministicScore(cat: Catalog, outcomes: CaseOutcome[]): DeterministicScore {
  const st = new Map(outcomes.map((o) => [o.id, o.status]));
  const counts: Record<CaseStatus, number> = { passed: 0, failed: 0, blocked: 0, skipped: 0, flaky: 0, inconclusive: 0 };
  for (const c of cat.cases) counts[st.get(c.id) ?? "skipped"]++;
  const cats = (Object.keys(CATEGORY_WEIGHTS) as Category[]).map((category) => {
    const cs = cat.cases.filter((c) => c.category === category);
    const ev = cs.filter((c) => ["passed", "failed"].includes(st.get(c.id) ?? ""));
    const pw = ev.filter((c) => st.get(c.id) === "passed").reduce((s, c) => s + c.weight, 0);
    const ew = ev.reduce((s, c) => s + c.weight, 0);
    return { category, weight: CATEGORY_WEIGHTS[category], score: ew > 0 ? Math.round((100 * pw) / ew) : null, passedWeight: pw, evaluatedWeight: ew, cases: cs.length, evaluated: ev.length };
  });
  const scored = cats.filter((c) => c.score !== null);
  const wsum = scored.reduce((s, c) => s + c.weight, 0);
  const overall = scored.length ? Math.round(scored.reduce((s, c) => s + c.weight * c.score!, 0) / wsum) : null;
  const total = cat.cases.reduce((s, c) => s + c.weight, 0), evW = cats.reduce((s, c) => s + c.evaluatedWeight, 0);
  const inputs = cat.cases.map((c) => `${c.id}=${st.get(c.id) ?? "skipped"}`).sort().join(",");
  return { formulaVersion: cat.formulaVersion, catalogVersion: cat.version, catalogHash: cat.catalogHash, overall, provisional: cats.some((c) => c.cases > 0 && c.score === null), categories: cats, counts, coverage: { evaluatedWeight: evW, totalWeight: total, pct: total ? Math.round((100 * evW) / total) : 0 }, inputsHash: sha(`${cat.catalogHash}|${cat.formulaVersion}|${inputs}`) };
}

/** Build the runnable config for the approved catalog. Public mode leaves out credentialed flows (their cases are skipped, not failed). */
export function catalogToConfig(cat: Catalog, base: Pick<QaConfig, "name" | "startCommand">, caseMode: "all" | "public"): QaConfig {
  return { name: base.name, startCommand: base.startCommand, baseUrl: cat.baseUrl, routes: cat.config.routes, api: cat.config.api, retries: cat.config.retries,
    workflows: cat.config.workflows.filter((w) => caseMode === "all" || w.mode === "public").map(({ name, steps, negative }) => ({ name, steps, negative })) };
}

let codeHashCache: string | undefined;
/** Hash of the tool source (packages and the api, worker and cli apps), so a run is only "comparable" with runs made by the same tool code. */
export function codeHash(): string {
  if (codeHashCache) return codeHashCache;
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const files: string[] = [];
  const walk = (d: string) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); } else if (e.name.endsWith(".ts")) files.push(p); } };
  for (const d of ["packages", "apps/api", "apps/worker", "apps/cli"]) walk(path.join(root, d));
  codeHashCache = sha(files.map((f) => path.relative(root, f) + ":" + sha(fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n"))).join("|")).slice(0, 16);
  return codeHashCache;
}
export function envFingerprint(x: { catalogHash: string; isolation: string; headed: boolean; browser: string; allowHosts: string[]; retries: number; caseMode: string }): { hash: string; parts: Record<string, unknown> } {
  const parts = { ...x, allowHosts: [...x.allowHosts].sort(), viewport: x.headed ? "real window" : "1366x850", locale: "en-US", timezone: "UTC", code: codeHash() };
  return { hash: sha(canonical(parts)).slice(0, 16), parts };
}

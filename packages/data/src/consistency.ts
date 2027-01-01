import fs from "node:fs";
import path from "node:path";
import { readResults } from "./results.ts";
import { summarize } from "@qa/core/coverage.ts";
import { TEST_STATUSES } from "@qa/core/result-schema.ts";
import { countsOf, moduleResults, rawFindings, type ModuleResult, type RegistryCounts, type RunDefect } from "./registry.ts";

/**
 * Report consistency: every number a screen or report shows must come from the same registry snapshot.
 * Checks the run folder for: each raw finding belongs to exactly one registry defect; BUG ids and fingerprints are
 * unique; the stored counts equal the counts recomputed from the defects; the run summary (when it carries counts)
 * agrees. Returns the failed checks; an empty list means consistent.
 */
export interface ConsistencyResult { ok: boolean; checks: number; failures: string[] }
const readJson = <T>(f: string, dflt: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return dflt; } };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function checkConsistency(outDir: string): ConsistencyResult {
  const failures: string[] = []; let checks = 0;
  const check = (ok: boolean, msg: string) => { checks++; if (!ok) failures.push(msg); };
  const reg = readJson<{ counts: RegistryCounts; defects: (RunDefect & { fingerprint: string })[]; modules?: ModuleResult[]; modulesSelected?: string[] | null } | null>(path.join(outDir, "registry.json"), null);
  const raw = rawFindings(outDir, readJson<{ project?: string }>(path.join(outDir, "registry.json"), {}).project ?? "site");
  check(!!reg || !raw.length, "the run has findings but no registry snapshot (registry.json)");
  if (!reg) return { ok: !failures.length, checks, failures };

  const owner = new Map<string, string[]>();
  for (const d of reg.defects) for (const id of d.defectIds ?? []) owner.set(id, [...(owner.get(id) ?? []), d.bug]);
  for (const r of raw) {
    const o = owner.get(r.id) ?? [];
    check(o.length === 1, o.length ? `finding ${r.id} is counted in ${o.length} defects (${o.join(", ")})` : `finding ${r.id} is in no registry defect`);
  }
  const rawIds = new Set(raw.map((r) => r.id));
  for (const [id, bugs] of owner) check(rawIds.has(id), `${bugs.join(", ")} refers to finding ${id}, which the run does not have`);
  check(new Set(reg.defects.map((d) => d.bug)).size === reg.defects.length, "a BUG id appears twice");
  check(new Set(reg.defects.map((d) => d.fingerprint)).size === reg.defects.length, "a fingerprint appears twice");

  const re = countsOf(reg.defects);
  for (const k of ["active", "needsVerification", "suspected", "notReproduced", "resolved", "informational", "total"] as const)
    check(re[k] === reg.counts[k], `stored ${k} = ${reg.counts[k]}, recomputed = ${re[k]}`);
  check(same(re.bySeverity, reg.counts.bySeverity), `severity counts differ: stored ${JSON.stringify(reg.counts.bySeverity)}, recomputed ${JSON.stringify(re.bySeverity)}`);
  check(re.bySeverity.CRITICAL + re.bySeverity.HIGH + re.bySeverity.MEDIUM + re.bySeverity.LOW === re.active, "active defects by severity do not add up to the active count");

  // Module results: recomputed from the same files and defects, they must match what the run stored; a module that did
  // not run (or was not selected) is never PASSED.
  if (reg.modules) {
    const again = moduleResults(outDir, reg.defects, reg.modulesSelected ?? undefined);
    for (const m of reg.modules) {
      const r = again.find((x) => x.id === m.id);
      check(!!r && r.status === m.status && r.active === m.active, `module ${m.id}: stored ${m.status} (${m.active} active), recomputed ${r?.status} (${r?.active} active)`);
      check(m.status !== "PASSED" || (m.selected && m.ran), `module ${m.id} is PASSED but did not run`);
      check(m.status !== "FAILED" || (m.active > 0 && m.selected && m.ran), `module ${m.id} is FAILED with ${m.active} active defect(s): FAILED must mean confirmed defects`);
      check(m.status !== "PASSED" || m.active === 0, `module ${m.id} is PASSED with ${m.active} active defect(s)`);
    }
    const byMod = reg.modules.reduce((n, m) => n + m.active, 0);
    check(byMod === reg.counts.active, `active defects by module add up to ${byMod}, the registry says ${reg.counts.active}`);
  }
  // Execution accounting: every planned test has exactly one terminal state, the ones that did not run say why, ids are
  // unique, and every coverage total matches the tests it summarizes.
  const res = readResults(outDir);
  if (res) {
    check(res.tests.every((t) => TEST_STATUSES.includes(t.status)), "a test has no valid terminal state");
    const silent = res.tests.filter((t) => t.status !== "PASSED" && t.status !== "FAILED" && !t.reason);
    check(!silent.length, `${silent.length} test(s) did not pass or fail and give no reason (e.g. ${silent[0]?.title})`);
    check(new Set(res.tests.map((t) => t.testId)).size === res.tests.length, "two tests share one test id");
    for (const [m, c] of Object.entries(res.coverage)) check(same(c, summarize(res.tests.filter((t) => t.moduleId === m))), `module ${m}: stored coverage differs from its tests`);
    for (const m of reg.modules ?? []) if (m.tests) check(same(m.tests, res.coverage[m.id]), `module ${m.id}: the verdict's test counts differ from results.json`);
  }
  const summary = readJson<{ registry?: RegistryCounts }>(path.join(outDir, "summary.json"), {});
  if (summary.registry) check(summary.registry.active === reg.counts.active && same(summary.registry.bySeverity, reg.counts.bySeverity), `run summary says ${summary.registry.active} active, the registry ${reg.counts.active}`);
  return { ok: !failures.length, checks, failures };
}

import fs from "node:fs";
import type { ExecutedCheck, Finding } from "./types.ts";

export interface TestCase { id: string; title: string; area: string; priority: string; mode: "public" | "credentialed" | "manual"; preconditions: string; steps: string[]; expected: string; automatedBy: string[]; }
export type TcResult = "Passed" | "Failed" | "Inconclusive" | "Not run";
export interface TcOutcome extends TestCase { result: TcResult; why: string; findings: number; }

export function loadTestCases(file?: string): TestCase[] {
  if (!file || !fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, "utf8")) as TestCase[];
}

/** A case is Failed if any linked check failed, Inconclusive if one errored (e.g. selector not found / runner failure),
 *  Passed only if every linked check that ran passed, otherwise Not run (never counted as a pass). */
export function evaluateTestCases(cases: TestCase[], executed: ExecutedCheck[], findings: Finding[]): TcOutcome[] {
  const match = (c: TestCase) => executed.filter((e) => c.automatedBy.some((p) => e.test_name === p || e.test_name.startsWith(p.endsWith(":") ? p : p + ":") || e.test_name === p));
  return cases.map((c) => {
    const m = match(c);
    const failed = m.filter((e) => e.status === "failed"), errored = m.filter((e) => e.status === "error");
    const ran = m.filter((e) => e.status === "passed");
    const linked = findings.filter((f) => c.automatedBy.some((p) => f.test_name === p || f.test_name.startsWith(p.endsWith(":") ? p : p + ":"))).length;
    if (failed.length) return { ...c, result: "Failed" as const, why: `failed: ${failed.map((e) => e.test_name).join(", ")}`, findings: linked };
    if (errored.length) return { ...c, result: "Inconclusive" as const, why: `could not be verified: ${errored.map((e) => e.test_name).join(", ")}`, findings: linked };
    if (ran.length && ran.length >= 1) return { ...c, result: "Passed" as const, why: `${ran.length} check(s) passed`, findings: linked };
    return { ...c, result: "Not run" as const, why: c.mode === "credentialed" ? "needs the credentialed run (or a previous step blocked it)" : "no matching check executed", findings: linked };
  });
}

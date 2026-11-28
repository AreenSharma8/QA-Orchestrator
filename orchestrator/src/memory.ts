import { createHash } from "node:crypto";
import type { ExecutedCheck, Finding } from "./types.ts";

export const EMBED_DIM = 128;

/** Deterministic feature-hashing embedding (lexical). This is a stand-in for a real embedding model; swap embed() to upgrade. */
export function embed(text: string): number[] {
  const v = new Array<number>(EMBED_DIM).fill(0);
  const toks = text.toLowerCase().replace(/[^a-z0-9_/.\- ]+/g, " ").split(/\s+/).filter((t) => t.length > 1);
  const grams = [...toks, ...toks.slice(1).map((t, i) => `${toks[i]}_${t}`)];
  for (const g of grams) {
    const h = createHash("md5").update(g).digest();
    v[h.readUInt16BE(0) % EMBED_DIM] += h[2] & 1 ? 1 : -1;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}
export const cosine = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
export const findingText = (f: Pick<Finding, "test_name" | "summary" | "expected" | "actual" | "location">) =>
  `${f.test_name} ${f.summary} expected ${f.expected} actual ${f.actual} ${f.location.endpoint ?? f.location.route ?? f.location.file ?? ""}`;

export interface RunRecord {
  run_id: string; project: string; target: string; commit: string; started: string; finished: string;
  environment: string; executed: ExecutedCheck[]; findings: Finding[];
  extra?: Record<string, unknown>; // catalog runs: catalog version/hash, environment fingerprint, case outcomes, deterministic score
}
export type DefectStatus = "open" | "resolved" | "regressed";
export interface Defect {
  fingerprint: string; test_name: string; summary: string; status: DefectStatus;
  first_seen_run: string; first_seen_commit: string; last_seen_run: string; occurrences: number;
  resolved_by_run?: string; fix_commit?: string; // set only after a passing retest
  unverified_since?: string; // open but not re-executed in later runs
}

/** Pure lifecycle: a defect is resolved ONLY when a later run executed the same test and it passed (no finding with that fingerprint). */
export function computeDefects(runs: RunRecord[]): Defect[] {
  const map = new Map<string, Defect>();
  for (const run of [...runs].sort((a, b) => a.started.localeCompare(b.started))) {
    const seen = new Set(run.findings.map((f) => f.fingerprint));
    for (const f of run.findings) {
      const d = map.get(f.fingerprint);
      if (!d) map.set(f.fingerprint, { fingerprint: f.fingerprint, test_name: f.test_name, summary: f.summary, status: "open", first_seen_run: run.run_id, first_seen_commit: f.commit, last_seen_run: run.run_id, occurrences: 1 });
      else { d.occurrences++; d.last_seen_run = run.run_id; d.summary = f.summary; if (d.status === "resolved") { d.status = "regressed"; delete d.resolved_by_run; delete d.fix_commit; } }
    }
    for (const d of map.values()) {
      if (seen.has(d.fingerprint) || d.status === "resolved") continue;
      const passedHere = run.executed.some((c) => c.test_name === d.test_name && c.status === "passed");
      if (passedHere && d.last_seen_run !== run.run_id) { d.status = "resolved"; d.resolved_by_run = run.run_id; d.fix_commit = run.commit; }
    }
  }
  return [...map.values()];
}

export interface Similar { fingerprint: string; test_name: string; summary: string; score: number; match: "exact-fingerprint" | "semantic"; status: DefectStatus | "unknown"; fix_commit?: string; note: string; }

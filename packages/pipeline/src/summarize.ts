import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Finding } from "@qa/core/types.ts";
import type { Similar } from "@qa/core/memory.ts";
import { llmTimeoutMs, llmConfigured } from "@qa/ai/llm.ts";
import { guardNote, guardSummary } from "@qa/core/guardrails.ts";

export interface Summary { executive_summary: string; notes: Record<string, string>; llm: boolean; dropped: string[]; }

function deterministic(findings: Finding[], dropped: string[] = []): Summary {
  const by = (c: string) => findings.filter((f) => f.classification === c).length;
  const notes: Record<string, string> = {};
  for (const f of findings) notes[f.fingerprint] = `${f.summary}. Expected: ${f.expected}. Actual: ${f.actual}.`;
  return { executive_summary: `${findings.length} finding(s): ${by("Confirmed")} Confirmed, ${by("Potential")} Potential, ${by("Needs Review")} Needs Review. Generated deterministically from tool output (no LLM).`, notes, llm: false, dropped };
}

/** LLM output is accepted only if every note maps to a real finding and cites only that finding's own evidence refs. */
export function validateLlmSummary(out: { executive_summary: string; finding_notes: { fingerprint: string; note: string; cited_evidence_refs: string[] }[] }, findings: Finding[]): Summary {
  const byFp = new Map(findings.map((f) => [f.fingerprint, f]));
  const notes: Record<string, string> = {}; const dropped: string[] = [];
  for (const n of out.finding_notes ?? []) {
    const f = byFp.get(n.fingerprint);
    if (!f) { dropped.push(`note for unknown fingerprint ${n.fingerprint}`); continue; }
    const allowed = new Set([...f.evidence_refs, f.raw_output_ref]);
    const bad = n.cited_evidence_refs.filter((r) => !allowed.has(r));
    if (bad.length) { dropped.push(`note for ${n.fingerprint} cited non-existent evidence: ${bad.join(", ")}`); continue; }
    const why = guardNote(n.note, f);
    if (why) { dropped.push(`note for ${n.fingerprint} rejected by guardrail: ${why}`); continue; }
    notes[n.fingerprint] = n.note;
  }
  for (const f of findings) if (!notes[f.fingerprint]) notes[f.fingerprint] = deterministic([f]).notes[f.fingerprint];
  const execBad = guardSummary(String(out.executive_summary ?? ""), findings);
  if (execBad) dropped.push(`executive summary rejected by guardrail: ${execBad}`);
  const exec = execBad ? deterministic(findings).executive_summary : String(out.executive_summary);
  return { executive_summary: exec, notes, llm: true, dropped };
}

export function summarize(findings: Finding[], history: Record<string, Similar[]>): Summary {
  if (!llmConfigured() || !findings.length) return deterministic(findings);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const py = process.env.QA_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  const slim = findings.map((f) => ({ fingerprint: f.fingerprint, test_name: f.test_name, severity: f.severity, classification: f.classification, summary: f.summary, expected: f.expected, actual: f.actual, evidence_refs: [...f.evidence_refs, f.raw_output_ref], similar_past: history[f.fingerprint] ?? [] }));
  const r = spawnSync(py, ["-I", path.join(here, "../../../ai/agent.py"), "summarize"], { input: JSON.stringify({ findings: slim }), encoding: "utf8", timeout: llmTimeoutMs() });
  if (r.status !== 0) return deterministic(findings, [`LLM summary failed: ${(r.stderr || "").slice(0, 200)}`]);
  try { return validateLlmSummary(JSON.parse(r.stdout), findings); } catch { return deterministic(findings, ["LLM summary unparsable"]); }
}

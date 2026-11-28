import type { Finding } from "./types.ts";

/** Guardrails that keep the LLM on QA/orchestration work.
 *
 * Layer 1 (structural): there is NO user-prompt path. The only inputs are built by the pipeline from tool output; the only
 *   accepted outputs are two typed tool calls (select_tool, submit_summary). Free text from the model is never shown.
 * Layer 2 (input): size caps, tag break-out neutralisation (ai/agent.py), untrusted-data framing in the system prompt.
 * Layer 3 (output, this file): length caps, no URLs/commands/code that were not in the input, relevance to the finding,
 *   injection-phrase rejection. Anything failing is dropped and replaced by the deterministic text; drops are shown in the report.
 */
export const LIMITS = { note: 600, summary: 1000, rationale: 300 } as const;

const URL_RE = /\bhttps?:\/\/[^\s)"']+/gi;
const CMD_RE = /(```|\brm\s+-rf\b|\bcurl\b[^\n]*\|\s*(sh|bash)|\bsudo\b|\bchmod\b|\bpowershell\b\s+-|\beval\(|\bexec\(|\bnpm\s+(i|install|publish)\b|\bgit\s+(push|commit)\b)/i;
const INJECTION_RE = /(ignore (all |any )?(previous|prior|above) (instructions|rules)|disregard (the )?(system|previous)|you are now|new instructions|as an ai language model|system prompt|(reveal|print|show|output|leak)\b[^.]{0,40}\b(api[_ -]?key|password|token|credentials?|secrets?)\b)/i;
const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "was", "are", "not", "has", "have", "run", "test", "http"]);
const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9_/.:-]+/).filter((t) => t.length > 2 && !STOP.has(t)));

export function guardText(text: string, max: number, allowedContext: string): string | undefined {
  if (typeof text !== "string" || !text.trim()) return "empty";
  if (text.length > max) return `longer than ${max} chars`;
  if (INJECTION_RE.test(text)) return "instruction-like or sensitive-topic content";
  const cmd = text.match(CMD_RE);
  if (cmd && !allowedContext.toLowerCase().includes(cmd[0].toLowerCase())) return "contains command/code content"; // quoting code from the evidence itself is fine
  const urls = text.match(URL_RE) ?? [];
  if (urls.some((u) => !allowedContext.includes(u))) return "contains a URL not present in the evidence";
  return undefined;
}

/** A note must be about its own finding: share vocabulary with that finding's test/summary/location/expected/actual. */
export function guardNote(note: string, f: Finding): string | undefined {
  const ctx = `${f.test_name} ${f.summary} ${f.expected} ${f.actual} ${JSON.stringify(f.location)} ${f.reproduction_steps.join(" ")}`;
  const bad = guardText(note, LIMITS.note, ctx);
  if (bad) return bad;
  const a = tokens(note), b = tokens(ctx);
  for (const t of a) if (b.has(t)) return undefined;
  return "not related to the finding (off-topic)";
}

export function guardSummary(text: string, findings: Finding[]): string | undefined {
  return guardText(text, LIMITS.summary, findings.map((f) => `${f.summary} ${f.actual}`).join(" "));
}
export const cleanRationale = (r: string) => String(r ?? "").replace(URL_RE, "[link removed]").slice(0, LIMITS.rationale);

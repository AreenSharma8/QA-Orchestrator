import fs from "node:fs";
import path from "node:path";
import type { Category, ExecutedCheck, RawFinding, RunnerResult, Severity } from "@qa/core/types.ts";
import { redact } from "@qa/core/redact.ts";
import { evidenceDir, rel, type RunnerCtx } from "./common.ts";

interface Rule { id: string; re: RegExp; exts: string[]; severity: Severity; category: Category; summary: string; classification: "Confirmed" | "Potential"; }
const JS = [".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx"], PY = [".py"];
export const RULES: Rule[] = [
  { id: "hardcoded-secret", re: /(sk_(live|test)_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|-----BEGIN (RSA |EC )?PRIVATE KEY-----)/, exts: [...JS, ...PY, ".json", ".env"], severity: "high", category: "security", summary: "Secret-like credential committed to source", classification: "Potential" },
  { id: "eval-usage", re: /\beval\s*\(/, exts: JS, severity: "medium", category: "security", summary: "Use of eval() can execute attacker-controlled code", classification: "Potential" },
  { id: "new-function", re: /\bnew Function\s*\(/, exts: JS, severity: "medium", category: "security", summary: "Dynamic code via new Function()", classification: "Potential" },
  { id: "innerhtml-assign", re: /\.innerHTML\s*=/, exts: [...JS, ".html"], severity: "low", category: "security", summary: "innerHTML assignment may allow XSS", classification: "Potential" },
  { id: "py-shell-true", re: /subprocess\.[a-z_]+\(.*shell\s*=\s*True/, exts: PY, severity: "medium", category: "security", summary: "subprocess with shell=True", classification: "Potential" },
  { id: "py-pickle-loads", re: /pickle\.loads?\(/, exts: PY, severity: "medium", category: "security", summary: "Unsafe deserialization with pickle", classification: "Potential" },
  { id: "empty-catch", re: /catch\s*(\([^)]*\))?\s*\{\s*\}/, exts: JS, severity: "low", category: "reliability", summary: "Empty catch block swallows errors", classification: "Potential" },
];
const SKIP = new Set(["node_modules", ".git", "dist", "build", "coverage", "__pycache__", ".venv"]);

function* walk(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p); else if (e.isFile() && fs.statSync(p).size < 1_000_000) yield p;
  }
}

export async function runStatic(ctx: RunnerCtx): Promise<RunnerResult> {
  const t0 = Date.now();
  if (!ctx.repoDir) throw new Error("static_scan requires repoDir");
  const dir = evidenceDir(ctx, "static");
  const checks: ExecutedCheck[] = [];
  const findings: RawFinding[] = [];
  const hits: Record<string, { file: string; line: number; excerpt: string }[]> = Object.fromEntries(RULES.map((r) => [r.id, []]));
  let scanned = 0;
  for (const file of walk(ctx.repoDir)) {
    const ext = path.extname(file).toLowerCase();
    const rules = RULES.filter((r) => r.exts.includes(ext));
    if (!rules.length) continue;
    scanned++;
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const relFile = path.relative(ctx.repoDir, file).split(path.sep).join("/");
    lines.forEach((ln, i) => { for (const r of rules) if (r.re.test(ln)) hits[r.id].push({ file: relFile, line: i + 1, excerpt: redact(ln.trim().slice(0, 200)) }); });
  }
  const rawPath = path.join(dir, "raw.json");
  fs.writeFileSync(rawPath, JSON.stringify({ scannedFiles: scanned, hits }, null, 2));
  for (const r of RULES) {
    const hs = hits[r.id];
    checks.push({ test_name: `static:${r.id}`, category: r.category, tool: "static_scan", status: hs.length ? "failed" : "passed" });
    for (const h of hs) findings.push({ tool: "static_scan", test_name: `static:${r.id}`, status: "failed", severity: r.severity, classification: r.classification, kind: "product_defect", category: r.category, summary: `${r.summary} (${h.file}:${h.line})`, expected: "no dangerous pattern", actual: h.excerpt, reproduction_steps: [`Open ${h.file} at line ${h.line}`], location: { file: h.file, line: h.line }, evidence_refs: [rel(ctx, rawPath)], raw_output_ref: rel(ctx, rawPath), confidence: 0.6, exception: r.id });
  }
  return { tool: "static_scan", tool_version: "builtin-patterns 1", environment: "", checks, findings, raw_output_ref: rel(ctx, rawPath), limitations: ["Regex pattern scan, not data-flow analysis; all hits are Potential until reviewed.", "Dependency vulnerability scanning is not included in this release."], duration_ms: Date.now() - t0 };
}

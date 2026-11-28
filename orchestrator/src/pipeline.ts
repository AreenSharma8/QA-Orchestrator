import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { ExecutedCheck, Finding, QaConfig, RawFinding, RunnerResult, Scope } from "./types.ts";
import { assertInScope } from "./scope.ts";
import { detectStack } from "./detect.ts";
import { proposePlan, validateStep } from "./plan.ts";
import { executeStep, type Isolation } from "./executor.ts";
import { fingerprintOf } from "./fingerprint.ts";
import { redact } from "./redact.ts";
import { computeDefects, type Similar } from "./memory.ts";
import { computeScore } from "./score.ts";
import { summarize } from "./summarize.ts";
import { writeReport, type Comparison } from "./report.ts";
import type { Store } from "./store.ts";
import { evaluateTestCases, loadTestCases } from "./testcases.ts";

export interface RunOptions {
  project: string; config: QaConfig; repoDir: string; scope: Scope; isolation: Isolation; store: Store; outDir: string;
  revision?: string; zap?: boolean; startApp?: { env?: Record<string, string> }; testCasesFile?: string; onProgress?: (m: string) => void;
}
export interface RunOutcome { run_id: string; runDir: string; findings: Finding[]; score: ReturnType<typeof computeScore>; reportHtml: string; reportPdf?: string; commit: string; }

export function resolveRevision(repoDir: string, declared?: string): string {
  if (declared) return declared;
  const g = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" });
  if (g.status === 0 && /^[0-9a-f]{40}$/.test(g.stdout.trim())) return g.stdout.trim();
  // Not a git checkout: content hash of the tree (explicitly labelled, not a commit SHA).
  const h = crypto.createHash("sha256");
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { if (["node_modules", ".git"].includes(e.name)) continue; const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { h.update(path.relative(repoDir, p)); h.update(fs.readFileSync(p)); } } };
  walk(repoDir);
  return `workspace-${h.digest("hex").slice(0, 16)}`;
}

async function waitFor(url: string, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const r = await fetch(url); if (r.status < 500) return; } catch {} await new Promise((r) => setTimeout(r, 300)); }
  throw new Error(`app did not become ready at ${url}`);
}

export async function runPipeline(o: RunOptions): Promise<RunOutcome> {
  const log = o.onProgress ?? (() => {});
  const run_id = `run-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`;
  const started = new Date().toISOString();
  const runDir = path.resolve(o.outDir, run_id);
  fs.mkdirSync(runDir, { recursive: true });

  // 1. validate permission + scope + revision
  if (!o.scope.authorizedBy.trim()) throw new Error("authorization attestation required (scope.authorizedBy)");
  assertInScope(o.config.baseUrl, o.scope);
  const commit = resolveRevision(o.repoDir, o.revision);
  fs.writeFileSync(path.join(runDir, "scope.json"), JSON.stringify({ scope: o.scope, target: o.config.baseUrl, commit, isolation: o.isolation }, null, 2));
  log(`scope ok: ${o.config.baseUrl} @ ${commit}`);

  // 2-3. detect stack, propose + validate plan
  const stack = detectStack(o.repoDir);
  const plan = proposePlan(stack, o.config, { zap: o.zap });
  for (const s of plan.steps) { const err = validateStep(s, o.config, stack); if (err) throw new Error(`invalid plan step ${s.id}: ${err}`); }
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify(plan, null, 2));
  log(`plan (${plan.planner}): ${plan.steps.map((s) => s.tool).join(" -> ")}`);

  // optional: operator-started target app (demo/local only)
  let app: ChildProcess | undefined;
  try {
    if (o.startApp) {
      if (!o.config.startCommand) throw new Error("--start requires startCommand in config");
      const port = new URL(o.config.baseUrl).port || "80";
      app = spawn(o.config.startCommand, { cwd: o.repoDir, shell: true, env: { ...process.env, PORT: port, ...(o.startApp.env ?? {}) }, stdio: "ignore", windowsHide: true });
      await waitFor(new URL("/api/health", o.config.baseUrl).toString(), 15000);
      log("target app started");
    }

    // 4. execute approved steps
    const results: RunnerResult[] = [];
    for (const step of plan.steps) {
      log(`running ${step.id} ${step.tool}…`);
      const res = await executeStep({ step, cfg: o.config, scope: o.scope, runDir, repoDir: o.repoDir, isolation: o.isolation });
      log(`  ${step.tool}: ${res.error ? "ERROR " + res.error.split("\n")[0] : `${res.checks.length} checks, ${res.findings.length} findings`}`);
      results.push(res);
    }

    // 5. normalize
    const executed: ExecutedCheck[] = results.flatMap((r) => r.checks);
    const limitations = results.flatMap((r) => r.limitations);
    const ts = () => new Date().toISOString();
    const raws: { f: RawFinding; r: RunnerResult }[] = [];
    let envFailures = 0;
    for (const r of results) {
      if (r.error) {
        envFailures++;
        limitations.push(`Tool ${r.tool} did not complete (${r.error.split("\n")[0]}); its checks are NOT assessed.`);
        raws.push({ r, f: { tool: r.tool, test_name: `runner:${r.tool}`, status: "error", severity: "info", classification: "Needs Review", kind: "environment_failure", category: "reliability", summary: `Runner ${r.tool} failed to complete`, expected: "runner completes", actual: redact(r.error.slice(0, 400)), reproduction_steps: [`re-run ${r.tool}`], location: {}, evidence_refs: [r.raw_output_ref].filter(Boolean), raw_output_ref: r.raw_output_ref, confidence: 0.2, exception: r.error.split("\n")[0] } });
      }
      for (const f of r.findings) raws.push({ f, r });
    }
    const byFp = new Map<string, Finding>();
    for (const { f, r } of raws) {
      const fp = fingerprintOf(f);
      const prev = byFp.get(fp);
      if (prev) { for (const e of f.evidence_refs) if (!prev.evidence_refs.includes(e)) prev.evidence_refs.push(e); continue; }
      byFp.set(fp, { ...f, summary: redact(f.summary), actual: redact(f.actual), run_id, target: o.config.baseUrl, commit, environment: r.environment, tool_version: r.tool_version, raw_output_ref: f.raw_output_ref ?? r.raw_output_ref, fingerprint: fp, timestamp: ts() });
    }
    const findings = [...byFp.values()];

    // 6. retrieve similar verified defects (before saving this run)
    const history: Record<string, Similar[]> = {};
    for (const f of findings) history[f.fingerprint] = await o.store.similar(o.project, f, 3, run_id);
    const prevRuns = await o.store.runs(o.project);
    const prevRun = prevRuns[prevRuns.length - 1];

    // 7. summarize with validation, persist, compare, score, report
    const summary = summarize(findings, history);
    const finished = new Date().toISOString();
    const environment = [...new Set(results.map((r) => r.environment))].join("; ");
    await o.store.saveRun({ run_id, project: o.project, target: o.config.baseUrl, commit, started, finished, environment, executed, findings });
    const defects = computeDefects(await o.store.runs(o.project));
    const comparison: Comparison = {
      previousRun: prevRun?.run_id,
      newFps: findings.filter((f) => !prevRun?.findings.some((p) => p.fingerprint === f.fingerprint)).map((f) => f.fingerprint),
      persistentFps: findings.filter((f) => prevRun?.findings.some((p) => p.fingerprint === f.fingerprint)).map((f) => f.fingerprint),
      resolved: defects.filter((d) => d.resolved_by_run === run_id),
      regressed: defects.filter((d) => d.status === "regressed" && d.last_seen_run === run_id),
    };
    const testCases = evaluateTestCases(loadTestCases(o.testCasesFile), executed, findings);
    fs.writeFileSync(path.join(runDir, "testcases.results.json"), JSON.stringify(testCases, null, 2));
    const score = computeScore(executed, findings, envFailures);
    fs.writeFileSync(path.join(runDir, "findings.json"), JSON.stringify(findings, null, 2));
    fs.writeFileSync(path.join(runDir, "score.json"), JSON.stringify(score, null, 2));
    const rep = await writeReport(runDir, { run_id, project: o.project, target: o.config.baseUrl, commit, environment, isolation: o.isolation, started, finished, scopeText: `hosts ${o.scope.allowedHosts.join(", ")}${o.scope.allowPrivate ? " (private/local explicitly allowed)" : ""}; authorized by: ${o.scope.authorizedBy}`, plan, executed, findings, score, summary, history, testCases, comparison, limitations: [...limitations, "Findings are limited to configured routes, workflows and API checks."], defects });
    log(`report: ${rep.html}`);
    return { run_id, runDir, findings, score, reportHtml: rep.html, reportPdf: rep.pdf, commit };
  } finally { if (app?.pid) { if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(app.pid), "/T", "/F"]); else app.kill("SIGKILL"); } }
}

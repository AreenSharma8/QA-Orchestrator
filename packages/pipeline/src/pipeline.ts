import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { ExecutedCheck, Finding, QaConfig, RawFinding, RunnerResult, Scope } from "@qa/core/types.ts";
import { assertInScope } from "@qa/core/scope.ts";
import { detectStack } from "@qa/core/detect.ts";
import { deterministicPlan, proposePlan, validateStep } from "./plan.ts";
import type { Catalog, CaseOutcome } from "@qa/core/catalog/types.ts";
import { deterministicScore, envFingerprint, evaluateCatalog, type Capture, type DeterministicScore } from "@qa/core/catalog/outcomes.ts";
import { executeStep, type Isolation } from "@qa/runner/executor.ts";
import { fingerprintOf } from "@qa/core/fingerprint.ts";
import { redact } from "@qa/core/redact.ts";
import { computeDefects, flakeRates, type Similar } from "@qa/core/memory.ts";
import type { TimelineEvent } from "@qa/core/timeline.ts";
import type { Impact } from "@qa/core/impact.ts";
import { computeScore } from "@qa/core/score.ts";
import { summarize } from "./summarize.ts";
import { writeReport, type Comparison } from "./report.ts";
import type { Store } from "./store.ts";
import { evaluateTestCases, loadTestCases } from "@qa/core/testcases.ts";

export interface RunOptions {
  project: string; config: QaConfig; repoDir: string; scope: Scope; isolation: Isolation; store: Store; outDir: string;
  revision?: string; zap?: boolean; startApp?: { env?: Record<string, string> }; testCasesFile?: string; onProgress?: (m: string) => void;
  /** Fixed-catalog regression mode: the approved catalog defines every test; the AI planner is not used. */
  catalog?: { cat: Catalog; approved: boolean; caseMode: "all" | "public"; file: string; pending?: { against: string; text: string } };
  /** Pull-request run: only what the changed files can affect (the config is already narrowed), against the PR's preview. */
  pr?: PrScope;
}
export interface PrScope { base: string; head: string; previewUrl?: string; impact: Impact }
export interface CatalogRunResult {
  catalog: { site: string; version: number; status: string; approved: boolean; catalogHash: string; file: string; caseMode: string; cases: number };
  outcomes: (CaseOutcome & { version: number; page: string; feature: string; category: string; severity: string; weight: number; expected: string; mode: string })[];
  score: DeterministicScore; env: { hash: string; parts: Record<string, unknown> };
  comparison: { previousRun?: string; comparable: boolean; reason: string; changes: { id: string; from: string; to: string }[]; previousScore?: number | null };
  flaky: string[];
  pending?: { against: string; text: string };   // a proposed catalog waiting for approval
}
export interface RunOutcome { run_id: string; runDir: string; findings: Finding[]; score: ReturnType<typeof computeScore>; reportHtml: string; reportPdf?: string; commit: string; catalogRun?: CatalogRunResult; }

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
  // The run's timeline (events.json): each phase and tool step with its start and duration.
  const timeline: TimelineEvent[] = [];
  const mark = (kind: TimelineEvent["kind"], label: string, status: TimelineEvent["status"] = "info", t0?: number) =>
    timeline.push({ at: new Date(t0 ?? Date.now()).toISOString(), kind, label, status, ms: t0 === undefined ? undefined : Date.now() - t0 });
  mark("phase", "run started");

  // 1. validate permission + scope + revision
  if (!o.scope.authorizedBy.trim()) throw new Error("authorization attestation required (scope.authorizedBy)");
  assertInScope(o.config.baseUrl, o.scope);
  const commit = resolveRevision(o.repoDir, o.revision);
  fs.writeFileSync(path.join(runDir, "scope.json"), JSON.stringify({ scope: o.scope, target: o.config.baseUrl, commit, isolation: o.isolation }, null, 2));
  log(`scope ok: ${o.config.baseUrl} @ ${commit}`);

  // 2-3. detect stack, propose + validate plan
  const stack = detectStack(o.repoDir);
  const plan = o.catalog ? deterministicPlan(stack, o.config, { zap: o.zap }) : proposePlan(stack, o.config, { zap: o.zap });
  if (o.pr) {
    plan.notes.push(o.pr.impact.full ? `Pull-request run (${o.pr.base}...${o.pr.head}): everything runs (${o.pr.impact.reasons[0] ?? "full"}).` : `Pull-request run (${o.pr.base}...${o.pr.head}): only ${o.pr.impact.routes.length} route(s), ${o.pr.impact.workflows.length} workflow(s) and ${o.pr.impact.api.length} API check(s) that ${o.pr.impact.changed.length} changed file(s) can affect.`);
    fs.writeFileSync(path.join(runDir, "impact.json"), JSON.stringify(o.pr, null, 2));
  }
  if (o.catalog) plan.notes.push(`Catalog mode: ${o.catalog.approved ? "approved" : "UNAPPROVED"} catalog v${o.catalog.cat.version} (${o.catalog.cat.catalogHash.slice(0, 12)}); fixed tests, fixed time limits and a fixed retry policy; the AI planner is not used.`);
  for (const s of plan.steps) { const err = validateStep(s, o.config, stack); if (err) throw new Error(`invalid plan step ${s.id}: ${err}`); }
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify(plan, null, 2));
  log(`plan (${plan.planner}): ${plan.steps.map((s) => s.tool).join(" -> ")}`);
  mark("phase", `plan (${plan.planner}): ${plan.steps.map((s) => s.tool).join(", ")}`);

  // optional: operator-started target app (demo/local only)
  let app: ChildProcess | undefined;
  try {
    if (o.startApp) {
      if (!o.config.startCommand) throw new Error("--start requires startCommand in config");
      const port = new URL(o.config.baseUrl).port || "80";
      app = spawn(o.config.startCommand, { cwd: o.repoDir, shell: true, env: { ...process.env, PORT: port, ...(o.startApp.env ?? {}) }, stdio: "ignore", windowsHide: true });
      await waitFor(new URL("/api/health", o.config.baseUrl).toString(), 15000);
      log("target app started");
      mark("phase", "target app started");
    }

    // 4. execute approved steps
    const results: RunnerResult[] = [];
    // Self-healing locators: what each working selector pointed at, kept per project between runs.
    const memFile = path.join(o.outDir, "locator-memory", `${o.project.replace(/[^A-Za-z0-9._-]+/g, "-")}.json`);
    const locatorMemory = (() => { try { return JSON.parse(fs.readFileSync(memFile, "utf8")) as RunnerResult["locatorMemory"]; } catch { return undefined; } })();
    for (const step of plan.steps) {
      log(`running ${step.id} ${step.tool}…`);
      const run = step.tool === "playwright_browser" && locatorMemory ? { ...step, args: { ...step.args, locatorMemory } } : step;
      const t0 = Date.now();
      const res = await executeStep({ step: run, cfg: o.config, scope: o.scope, runDir, repoDir: o.repoDir, isolation: o.isolation });
      mark("step", `${step.id} ${step.tool}: ${res.error ? `error: ${res.error.split("\n")[0].slice(0, 120)}` : `${res.checks.length} checks, ${res.findings.length} findings`}`, res.error ? "fail" : res.findings.length ? "warn" : "pass", t0);
      if (res.locatorMemory && Object.keys(res.locatorMemory).length) {
        fs.mkdirSync(path.dirname(memFile), { recursive: true });
        fs.writeFileSync(memFile, JSON.stringify({ ...locatorMemory, ...res.locatorMemory }, null, 2));
      }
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

    // 7a. fixed-catalog mode: one status per approved case, then the deterministic score
    let catalogRun: CatalogRunResult | undefined;
    if (o.catalog) {
      const cat = o.catalog.cat;
      let captures: Capture[] = [];
      try { captures = (JSON.parse(fs.readFileSync(path.join(runDir, "evidence", "playwright", "captures.json"), "utf8")) as { captures: Capture[] }).captures; } catch {}
      const outcomes = evaluateCatalog(cat, executed, findings, captures);
      const det = deterministicScore(cat, outcomes);
      const browser = results.find((r) => r.tool === "playwright_browser")?.tool_version ?? "n/a";
      const env = envFingerprint({ catalogHash: cat.catalogHash, isolation: o.isolation, headed: !!process.env.QA_HEADED, browser: browser.replace(/\.\d+(\.\d+)*\s/, " "), allowHosts: o.scope.allowedHosts, retries: o.config.retries ?? 0, caseMode: o.catalog.caseMode });
      const prev = [...prevRuns].reverse().find((r) => (r.extra as { catalog_hash?: string } | undefined)?.catalog_hash === cat.catalogHash);
      const px = prev?.extra as { env_fingerprint?: string; case_outcomes?: Record<string, string>; det_score?: number | null } | undefined;
      const changes = px?.case_outcomes ? outcomes.filter((x) => px.case_outcomes![x.id] !== x.status).map((x) => ({ id: x.id, from: px.case_outcomes![x.id] ?? "absent", to: x.status })) : [];
      const comparable = !!prev && px?.env_fingerprint === env.hash;
      const byId = new Map(cat.cases.map((c) => [c.id, c]));
      catalogRun = {
        catalog: { site: cat.site, version: cat.version, status: cat.status, approved: o.catalog.approved, catalogHash: cat.catalogHash, file: o.catalog.file, caseMode: o.catalog.caseMode, cases: cat.cases.length },
        outcomes: outcomes.map((x) => { const c = byId.get(x.id)!; return { ...x, version: c.version, page: c.page, feature: c.feature, category: c.category, severity: c.severity, weight: c.weight, expected: c.expected, mode: c.mode }; }),
        score: det, env,
        comparison: { previousRun: prev?.run_id, comparable, reason: !prev ? "no earlier run with this catalog" : comparable ? "same catalog, same execution environment" : "same catalog but a different execution environment (see fingerprint)", changes, previousScore: px?.det_score },
        flaky: outcomes.filter((x) => x.status === "flaky").map((x) => x.id),
        pending: o.catalog.pending,
      };
      fs.writeFileSync(path.join(runDir, "catalog.results.json"), JSON.stringify(catalogRun, null, 2));
      log(`catalog v${cat.version}: ${Object.entries(det.counts).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ")}`);
    }

    // 7. summarize with validation, persist, compare, score, report
    const summary = summarize(findings, history);
    const finished = new Date().toISOString();
    const environment = [...new Set(results.map((r) => r.environment))].join("; ");
    await o.store.saveRun({ run_id, project: o.project, target: o.config.baseUrl, commit, started, finished, environment, executed, findings,
      extra: o.pr ? { kind: "pr", base: o.pr.base, head: o.pr.head, full: o.pr.impact.full } : catalogRun ? { catalog_version: catalogRun.catalog.version, catalog_hash: catalogRun.catalog.catalogHash, catalog_approved: catalogRun.catalog.approved, env_fingerprint: catalogRun.env.hash, case_mode: catalogRun.catalog.caseMode, case_outcomes: Object.fromEntries(catalogRun.outcomes.map((x) => [x.id, x.status])), det_score: catalogRun.score.overall, inputs_hash: catalogRun.score.inputsHash } : undefined });
    const defects = computeDefects(await o.store.runs(o.project));
    mark("phase", `scored and compared with ${prevRun ? `run ${prevRun.run_id}` : "no earlier run"}`);
    const comparison: Comparison = {
      previousRun: prevRun?.run_id,
      newFps: findings.filter((f) => !prevRun?.findings.some((p) => p.fingerprint === f.fingerprint)).map((f) => f.fingerprint),
      persistentFps: findings.filter((f) => prevRun?.findings.some((p) => p.fingerprint === f.fingerprint)).map((f) => f.fingerprint),
      resolved: defects.filter((d) => d.resolved_by_run === run_id),
      regressed: defects.filter((d) => d.status === "regressed" && d.last_seen_run === run_id),
    };
    const runsNow = await o.store.runs(o.project);
    const flakes = flakeRates(runsNow);
    const testCases = evaluateTestCases(loadTestCases(o.testCasesFile), executed, findings);
    fs.writeFileSync(path.join(runDir, "testcases.results.json"), JSON.stringify(testCases, null, 2));
    const score = computeScore(executed, findings, envFailures);
    fs.writeFileSync(path.join(runDir, "findings.json"), JSON.stringify(findings, null, 2));
    fs.writeFileSync(path.join(runDir, "score.json"), JSON.stringify(score, null, 2));
    fs.writeFileSync(path.join(runDir, "flakes.json"), JSON.stringify(flakes, null, 2));
    mark("phase", "writing the report");
    fs.writeFileSync(path.join(runDir, "events.json"), JSON.stringify(timeline, null, 2));
    const rep = await writeReport(runDir, { run_id, project: o.project, target: o.config.baseUrl, commit, environment, isolation: o.isolation, started, finished, scopeText: `hosts ${o.scope.allowedHosts.join(", ")}${o.scope.allowPrivate ? " (private/local explicitly allowed)" : ""}; authorized by: ${o.scope.authorizedBy}`, plan, executed, findings, score, summary, history, testCases, catalogRun, comparison, limitations: [...limitations, "Findings are limited to configured routes, workflows and API checks."], defects, timeline, flakes, runCount: runsNow.length, pr: o.pr });
    log(`report: ${rep.html}`);
    return { run_id, runDir, findings, score, reportHtml: rep.html, reportPdf: rep.pdf, commit, catalogRun };
  } finally { if (app?.pid) { if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(app.pid), "/T", "/F"]); else app.kill("SIGKILL"); } }
}

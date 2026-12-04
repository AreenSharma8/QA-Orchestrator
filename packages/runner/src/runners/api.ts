import fs from "node:fs";
import path from "node:path";
import type { ExecutedCheck, QaConfig, RawFinding, RunnerResult } from "@qa/core/types.ts";
import { resolveInScope } from "@qa/core/scope.ts";
import { redact } from "@qa/core/redact.ts";
import { evidenceDir, rel, type RunnerCtx } from "./common.ts";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]); // production writes disabled by default

function subsetMismatch(expected: Record<string, unknown>, actual: unknown): string | undefined {
  if (typeof actual !== "object" || actual === null) return `body is not a JSON object`;
  for (const [k, v] of Object.entries(expected)) {
    const a = (actual as Record<string, unknown>)[k];
    if (JSON.stringify(a) !== JSON.stringify(v)) return `${k}: expected ${JSON.stringify(v)}, got ${JSON.stringify(a)}`;
  }
  return undefined;
}

export async function runApiChecks(cfg: QaConfig, ctx: RunnerCtx): Promise<RunnerResult> {
  const t0 = Date.now();
  const dir = evidenceDir(ctx, "api");
  const checks: ExecutedCheck[] = [];
  const findings: RawFinding[] = [];
  const exchanges: unknown[] = [];
  const one = async (c: QaConfig["api"][number]): Promise<void> => {
    const name = `api:${c.name}`;
    if (!SAFE_METHODS.has(c.method)) {
      checks.push({ test_name: name, category: "functionality", tool: "api_checks", status: "skipped" });
      return;
    }
    const url = resolveInScope(cfg.baseUrl, c.path, ctx.scope);
    const ex: Record<string, unknown> = { name, method: c.method, url };
    let status = 0, body: unknown, text = ""; const t0r = Date.now();
    try {
      const res = await fetch(url, { method: c.method, redirect: "manual", signal: AbortSignal.timeout(30000) });
      status = res.status; text = await res.text();
      try { body = JSON.parse(text); } catch { body = undefined; }
      ex.status = status; ex.elapsed_ms = Date.now() - t0r; ex.response = redact(text.slice(0, 2000));
    } catch (e) {
      ex.error = String(e);
      exchanges.push(ex);
      checks.push({ test_name: name, category: "functionality", tool: "api_checks", status: "error" });
      findings.push({ tool: "api_checks", test_name: name, status: "error", severity: "medium", classification: "Needs Review", kind: "environment_failure", category: "reliability", summary: `API check ${c.name} could not reach ${c.path}`, expected: `HTTP ${c.expectStatus}`, actual: redact(String(e)), reproduction_steps: [`${c.method} ${url}`], location: { endpoint: c.path, method: c.method }, evidence_refs: [], confidence: 0.3, exception: String(e).split("\n")[0] });
      return;
    }
    exchanges.push(ex);
    const loc = { endpoint: c.path, method: c.method };
    const steps = [`${c.method} ${url}`];
    let failed = false;
    if (status !== c.expectStatus) {
      failed = true;
      const is5xx = status >= 500;
      findings.push({ tool: "api_checks", test_name: name, status: "failed", severity: is5xx ? "high" : "medium", classification: "Confirmed", kind: "product_defect", category: is5xx ? "reliability" : "functionality", summary: `${c.method} ${c.path} returned HTTP ${status}, expected ${c.expectStatus}`, expected: `HTTP ${c.expectStatus}`, actual: `HTTP ${status}: ${redact(text.slice(0, 200))}`, reproduction_steps: steps, location: loc, evidence_refs: [], confidence: 0.95, exception: is5xx ? `${status} ${text.slice(0, 160)}` : `status ${status}` });
    } else if (c.expectJson) {
      const mm = subsetMismatch(c.expectJson, body);
      if (mm) {
        failed = true;
        findings.push({ tool: "api_checks", test_name: name, status: "failed", severity: "medium", classification: "Confirmed", kind: "product_defect", category: "functionality", summary: `${c.method} ${c.path} response differs from expectation (${mm})`, expected: JSON.stringify(c.expectJson), actual: redact(text.slice(0, 300)), reproduction_steps: steps, location: loc, evidence_refs: [], confidence: 0.95, exception: mm });
      }
    }
    const elapsed = Date.now() - t0r;
    const latName = `api-latency:${c.name}`;
    const slow = elapsed > 3000;
    checks.push({ test_name: latName, category: "reliability", tool: "api_checks", status: slow ? "failed" : "passed" });
    if (slow) findings.push({ tool: "api_checks", test_name: latName, status: "failed", severity: elapsed > 8000 ? "high" : "medium", classification: "Confirmed", kind: "product_defect", category: "reliability", summary: `${c.method} ${c.path} took ${(elapsed / 1000).toFixed(1)} s to respond (HTTP ${status})`, expected: "API responds within 3 s", actual: `${elapsed} ms, HTTP ${status}`, reproduction_steps: steps, location: loc, evidence_refs: [], confidence: 0.9, exception: "slow-api" });
    checks.push({ test_name: name, category: "functionality", tool: "api_checks", status: failed ? "failed" : "passed" });
  };
  // Fixed retry policy: a failed check is repeated once after 2 s; disagreeing results are "flaky" (reported, excluded from the score).
  for (const c of cfg.api) {
    const c0 = checks.length, f0 = findings.length;
    await one(c);
    if (!(cfg.retries ?? 0) || !checks.slice(c0).some((x) => x.status === "failed")) continue;
    const first = checks.splice(c0); findings.splice(f0);
    await new Promise((r) => setTimeout(r, 2000));
    await one(c);
    const flaky = new Set<string>();
    for (const b of checks.slice(c0)) { const a = first.find((x) => x.test_name === b.test_name); if (a && (a.status === "failed") !== (b.status === "failed")) { b.detail = `attempt 1: ${a.status}; attempt 2: ${b.status}`; b.status = "flaky"; flaky.add(b.test_name); } }
    for (let i = findings.length - 1; i >= f0; i--) if (flaky.has(findings[i].test_name)) findings.splice(i, 1);
  }
  const rawPath = path.join(dir, "exchanges.json");
  fs.writeFileSync(rawPath, JSON.stringify(exchanges, null, 2));
  for (const f of findings) { f.raw_output_ref = rel(ctx, rawPath); f.evidence_refs.push(rel(ctx, rawPath)); }
  return { tool: "api_checks", tool_version: `node ${process.version} fetch`, environment: "", checks, findings, raw_output_ref: rel(ctx, rawPath), limitations: ["Only safe methods (GET/HEAD/OPTIONS) are executed; write endpoints are skipped.", "Assertions limited to status and JSON subset match."], duration_ms: Date.now() - t0 };
}

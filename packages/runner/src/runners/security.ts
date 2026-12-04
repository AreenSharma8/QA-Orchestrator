import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ExecutedCheck, QaConfig, RawFinding, RunnerResult } from "@qa/core/types.ts";
import { resolveInScope } from "@qa/core/scope.ts";
import { evidenceDir, rel, type RunnerCtx } from "./common.ts";

/** Passive baseline: single GET of the base URL; optional OWASP ZAP baseline (passive spider only) when requested and Docker is usable. */
export async function runSecurityBaseline(cfg: QaConfig, ctx: RunnerCtx, opts: { zap?: boolean } = {}): Promise<RunnerResult> {
  const t0 = Date.now();
  const dir = evidenceDir(ctx, "security");
  const url = resolveInScope(cfg.baseUrl, "/", ctx.scope);
  const isHttps = url.startsWith("https:");
  const checks: ExecutedCheck[] = [];
  const findings: RawFinding[] = [];
  const limitations = [
    "Passive checks only: one GET of the base URL; no active attacks, no authentication, no fuzzing.",
    "Absence of findings is not a security certification.",
  ];
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10000) });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => (headers[k] = v));
  const setCookies = res.headers.getSetCookie?.() ?? [];
  const rawPath = path.join(dir, "headers.json");
  fs.writeFileSync(rawPath, JSON.stringify({ url, status: res.status, headers, setCookies }, null, 2));
  const ref = rel(ctx, rawPath);

  const need: [string, string, "medium" | "low"][] = [
    ["content-security-policy", "Content-Security-Policy", "medium"],
    ["x-frame-options", "X-Frame-Options (or CSP frame-ancestors)", "medium"],
    ["x-content-type-options", "X-Content-Type-Options: nosniff", "low"],
    ["referrer-policy", "Referrer-Policy", "low"],
  ];
  for (const [h, label, sev] of need) {
    const name = `security-header:${h}`;
    const missing = !headers[h] && !(h === "x-frame-options" && /frame-ancestors/.test(headers["content-security-policy"] ?? ""));
    checks.push({ test_name: name, category: "security", tool: "security_baseline", status: missing ? "failed" : "passed" });
    if (missing) findings.push({ tool: "security_baseline", test_name: name, status: "failed", severity: sev, classification: "Confirmed", kind: "product_defect", category: "security", summary: `Missing security header: ${label}`, expected: `${label} present on response`, actual: "header absent", reproduction_steps: [`curl -sI ${url}`], location: { endpoint: "/", method: "GET" }, evidence_refs: [ref], raw_output_ref: ref, confidence: 0.95, exception: `missing ${h}` });
  }
  if (isHttps) {
    const missing = !headers["strict-transport-security"];
    checks.push({ test_name: "security-header:hsts", category: "security", tool: "security_baseline", status: missing ? "failed" : "passed" });
    if (missing) findings.push({ tool: "security_baseline", test_name: "security-header:hsts", status: "failed", severity: "medium", classification: "Confirmed", kind: "product_defect", category: "security", summary: "Missing Strict-Transport-Security on HTTPS response", expected: "HSTS header", actual: "absent", reproduction_steps: [`curl -sI ${url}`], location: { endpoint: "/", method: "GET" }, evidence_refs: [ref], raw_output_ref: ref, confidence: 0.95, exception: "missing hsts" });
  }
  const leak = headers["x-powered-by"];
  checks.push({ test_name: "security-header:x-powered-by", category: "security", tool: "security_baseline", status: leak ? "failed" : "passed" });
  if (leak) findings.push({ tool: "security_baseline", test_name: "security-header:x-powered-by", status: "failed", severity: "low", classification: "Confirmed", kind: "product_defect", category: "security", summary: `Technology disclosure via X-Powered-By: ${leak}`, expected: "no server technology disclosure", actual: `X-Powered-By: ${leak}`, reproduction_steps: [`curl -sI ${url}`], location: { endpoint: "/", method: "GET" }, evidence_refs: [ref], raw_output_ref: ref, confidence: 0.95, exception: "x-powered-by present" });
  for (const c of setCookies) {
    const cname = c.split("=")[0];
    const name = `cookie-flags:${cname}`;
    const issues = [!/;\s*httponly/i.test(c) && "HttpOnly", isHttps && !/;\s*secure/i.test(c) && "Secure", !/;\s*samesite=/i.test(c) && "SameSite"].filter(Boolean) as string[];
    checks.push({ test_name: name, category: "security", tool: "security_baseline", status: issues.length ? "failed" : "passed" });
    if (issues.length) findings.push({ tool: "security_baseline", test_name: name, status: "failed", severity: "medium", classification: "Confirmed", kind: "product_defect", category: "security", summary: `Cookie "${cname}" lacks ${issues.join(", ")}`, expected: "cookie sets HttpOnly/SameSite (and Secure on HTTPS)", actual: `Set-Cookie: ${cname}=[REDACTED]${c.slice(c.indexOf(";"))}`, reproduction_steps: [`curl -sI ${url}`], location: { endpoint: "/", method: "GET" }, evidence_refs: [ref], raw_output_ref: ref, confidence: 0.9, exception: `cookie ${issues.join(",")}` });
  }

  let version = "builtin-passive 1";
  if (opts.zap) {
    const z = runZap(url, dir, ctx);
    checks.push(...z.checks); findings.push(...z.findings); limitations.push(...z.limitations);
    if (z.ran) version = "builtin-passive 1 + zap-baseline (zaproxy:stable)";
  }
  return { tool: "security_baseline", tool_version: version, environment: "", checks, findings, raw_output_ref: ref, limitations, duration_ms: Date.now() - t0 };
}

/** ZAP baseline (passive). Must run on a host with Docker: it launches its own container. */
export function runZap(url: string, dir: string, ctx: RunnerCtx): { ran: boolean; checks: ExecutedCheck[]; findings: RawFinding[]; limitations: string[] } {
  const out = { ran: false, checks: [] as ExecutedCheck[], findings: [] as RawFinding[], limitations: [] as string[] };
  const dockerOk = spawnSync("docker", ["info"], { timeout: 15000 }).status === 0;
  if (!dockerOk) { out.limitations.push("OWASP ZAP baseline requested but Docker was not available: ZAP did NOT run."); return out; }
  const zapUrl = url.replace(/\/\/(localhost|127\.0\.0\.1)/, "//host.docker.internal");
  const r = spawnSync("docker", ["run", "--rm", "--label", "qa.managed=1", "--label", "qa.kind=zap", "--label", `qa.created=${Math.floor(Date.now() / 1000)}`, "--label", "qa.max_runtime_s=900", "--user", "root", "--cap-drop", "ALL", "--cap-add", "DAC_OVERRIDE", "--cap-add", "CHOWN", "--cap-add", "FOWNER", "--security-opt", "no-new-privileges", "--memory", "1g", "--cpus", "2", "--pids-limit", "512", "--add-host", "host.docker.internal:host-gateway", "-v", `${dir}:/zap/wrk:rw`, "ghcr.io/zaproxy/zaproxy:stable", "zap-baseline.py", "-t", zapUrl, "-J", "zap.json", "-m", "1", "-I"], { timeout: 240000, encoding: "utf8" });
  fs.writeFileSync(path.join(dir, "zap.log"), (r.stdout ?? "") + (r.stderr ?? ""));
  const zjson = path.join(dir, "zap.json");
  if (!fs.existsSync(zjson)) { out.limitations.push(`ZAP baseline failed to produce a report (exit ${r.status}); see evidence/security/zap.log.`); return out; }
  out.ran = true;
  out.limitations.push("ZAP baseline = passive spider/scan limited to 1 minute; not an active scan.");
  const z = JSON.parse(fs.readFileSync(zjson, "utf8"));
  for (const site of z.site ?? []) for (const a of site.alerts ?? []) {
    const sev = a.riskcode === "3" ? "high" : a.riskcode === "2" ? "medium" : a.riskcode === "1" ? "low" : "info";
    const name = `zap:${a.pluginid}`;
    out.checks.push({ test_name: name, category: "security", tool: "security_baseline", status: "failed" });
    out.findings.push({ tool: "security_baseline", test_name: name, status: "failed", severity: sev, classification: "Needs Review", kind: "product_defect", category: "security", summary: `ZAP: ${a.name}`, expected: "no alert", actual: String(a.desc ?? "").replace(/<[^>]+>/g, "").slice(0, 300), reproduction_steps: [`Run ZAP baseline against ${url}`], location: { endpoint: "/" }, evidence_refs: [rel(ctx, zjson), rel(ctx, path.join(dir, "zap.log"))], raw_output_ref: rel(ctx, zjson), confidence: 0.5, exception: a.name });
  }
  return out;
}

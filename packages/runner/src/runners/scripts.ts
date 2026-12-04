import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { RawFinding, RunnerResult } from "@qa/core/types.ts";
import { redact } from "@qa/core/redact.ts";
import { evidenceDir, rel, type RunnerCtx } from "./common.ts";

export const ALLOWED_SCRIPTS = ["test", "lint", "typecheck"] as const;

/** Runs allowlisted package.json scripts (test/lint/typecheck) with a timeout. Failures are test_failure, not product defects, until reviewed. */
export async function runProjectScripts(ctx: RunnerCtx, args: { scripts: string[]; timeout_s: number }): Promise<RunnerResult> {
  const t0 = Date.now();
  const dir = evidenceDir(ctx, "scripts");
  const checks: RunnerResult["checks"] = [];
  const findings: RawFinding[] = [];
  const out: Record<string, unknown> = {};
  for (const s of args.scripts) {
    if (!(ALLOWED_SCRIPTS as readonly string[]).includes(s)) throw new Error(`script not allowlisted: ${s}`);
    const r = spawnSync("npm", ["run", s, "--silent"], { cwd: ctx.repoDir, timeout: args.timeout_s * 1000, encoding: "utf8", shell: process.platform === "win32", env: { ...process.env, CI: "1" } });
    const log = redact((r.stdout ?? "") + (r.stderr ?? ""));
    const logPath = path.join(dir, `${s}.log`);
    fs.writeFileSync(logPath, log);
    const timedOut = r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    out[s] = { status: r.status, timedOut: !!timedOut };
    const failed = r.status !== 0;
    checks.push({ test_name: `script:${s}`, category: "reliability", tool: "project_scripts", status: timedOut ? "error" : failed ? "failed" : "passed" });
    if (failed) findings.push({ tool: "project_scripts", test_name: `script:${s}`, status: timedOut ? "error" : "failed", severity: "medium", classification: "Needs Review", kind: timedOut ? "inconclusive" : "test_failure", category: "reliability", summary: `npm run ${s} ${timedOut ? "timed out" : `exited with ${r.status}`}`, expected: "exit code 0", actual: log.slice(-400), reproduction_steps: [`npm run ${s}`], location: { file: "package.json" }, evidence_refs: [rel(ctx, logPath)], confidence: 0.6, exception: `script ${s} exit ${r.status}` });
  }
  const rawPath = path.join(dir, "raw.json");
  fs.writeFileSync(rawPath, JSON.stringify(out, null, 2));
  for (const f of findings) f.raw_output_ref = rel(ctx, rawPath);
  return { tool: "project_scripts", tool_version: `npm ${process.version}`, environment: "", checks, findings, raw_output_ref: rel(ctx, rawPath), limitations: ["Runs only allowlisted scripts (test, lint, typecheck). A failing script is a test_failure until a human confirms a product defect."], duration_ms: Date.now() - t0 };
}

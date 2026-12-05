// Runs ONE approved tool. Invoked as a child process (local) or as the container entrypoint (docker).
// usage: runner-cli <tool> <job.json>   job.json = { cfg, scope, runDir, repoDir?, args }
import fs from "node:fs";
import type { QaConfig, RunnerResult, Scope, ToolName } from "@qa/core/types.ts";
import { runPlaywright } from "./runners/playwright.ts";
import { runApiChecks } from "./runners/api.ts";
import { runStatic } from "./runners/static.ts";
import { runSecurityBaseline } from "./runners/security.ts";
import { runProjectScripts } from "./runners/scripts.ts";
import { runVisualGrid } from "./runners/visual.ts";

const [tool, jobPath] = process.argv.slice(2) as [ToolName, string];
const job = JSON.parse(fs.readFileSync(jobPath, "utf8")) as { cfg: QaConfig; scope: Scope; runDir: string; repoDir?: string; args: Record<string, unknown> };
const ctx = { runDir: job.runDir, repoDir: job.repoDir, scope: job.scope, baseUrl: job.cfg.baseUrl };

async function main(): Promise<RunnerResult> {
  switch (tool) {
    case "playwright_browser": return runPlaywright(job.cfg, ctx, { locatorMemory: job.args.locatorMemory as Record<string, import("./heal.ts").ElementMemory> | undefined });
    case "api_checks": return runApiChecks(job.cfg, ctx);
    case "static_scan": return runStatic(ctx);
    case "security_baseline": return runSecurityBaseline(job.cfg, ctx, { zap: !!job.args.zap });
    case "project_scripts": return runProjectScripts(ctx, { scripts: (job.args.scripts as string[]) ?? [], timeout_s: Number(job.args.timeout_s ?? 120) });
    case "visual_grid": return runVisualGrid(job.cfg, ctx);
    default: throw new Error(`tool not in catalog: ${tool}`);
  }
}
main().then((r) => { fs.writeFileSync(`${job.runDir}/result-${tool}.json`, JSON.stringify(r)); process.exit(0); },
  (e) => { fs.writeFileSync(`${job.runDir}/result-${tool}.json`, JSON.stringify({ tool, tool_version: "n/a", environment: "", checks: [], findings: [], raw_output_ref: "", limitations: [], duration_ms: 0, error: String(e?.stack ?? e) })); process.exit(0); });

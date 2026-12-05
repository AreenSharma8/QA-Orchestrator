import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plan, PlanStep, QaConfig, StackReport, ToolName } from "@qa/core/types.ts";
import { ALLOWED_SCRIPTS } from "@qa/runner/runners/scripts.ts";
import { llmConfigured, llmNote, llmTimeoutMs } from "@qa/ai/llm.ts";
import { cleanRationale } from "@qa/core/guardrails.ts";

/** The approved tool catalog. The model may only select from here; args are validated by validateStep(). */
export const CATALOG: Record<ToolName, { description: string; maxTimeout: number; argKeys: string[] }> = {
  playwright_browser: { description: "Headless Chromium checks on configured routes/workflows: navigation, console/network errors, a11y smoke, responsive overflow, screenshots+traces.", maxTimeout: 1800, argKeys: [] },
  api_checks: { description: "Safe-method (GET/HEAD/OPTIONS) API expected-vs-actual checks from config.", maxTimeout: 120, argKeys: [] },
  static_scan: { description: "Pattern-based static scan of repository files with file/line evidence.", maxTimeout: 120, argKeys: [] },
  security_baseline: { description: "Passive security baseline: headers, cookie flags; optional OWASP ZAP baseline (passive).", maxTimeout: 300, argKeys: ["zap"] },
  project_scripts: { description: "Run allowlisted package.json scripts (test, lint, typecheck).", maxTimeout: 300, argKeys: ["scripts", "timeout_s"] },
  visual_grid: { description: "Cross-browser visual grid: Chromium, Firefox and WebKit at desktop, tablet and phone widths for configured routes; pixel diff against baselines, layout checks, browser-specific errors.", maxTimeout: 1800, argKeys: [] },
};
const MAX_STEPS = 8;

export function validateStep(s: PlanStep, cfg: QaConfig, stack: StackReport): string | undefined {
  const spec = CATALOG[s.tool];
  if (!spec) return `tool not in catalog: ${s.tool}`;
  if (!Number.isFinite(s.timeout_s) || s.timeout_s <= 0 || s.timeout_s > spec.maxTimeout) return `timeout out of bounds for ${s.tool}`;
  for (const k of Object.keys(s.args)) if (!spec.argKeys.includes(k)) return `arg not allowed for ${s.tool}: ${k}`;
  if (s.tool === "project_scripts") {
    const sc = s.args.scripts;
    if (!Array.isArray(sc) || !sc.every((x) => typeof x === "string" && (ALLOWED_SCRIPTS as readonly string[]).includes(x) && x in stack.scripts)) return "scripts must be allowlisted and exist in package.json";
  }
  if (s.tool === "api_checks" && cfg.api.length === 0) return "no api checks configured";
  if (s.tool === "playwright_browser" && cfg.routes.length === 0 && cfg.workflows.length === 0) return "nothing configured for browser";
  if (s.tool === "visual_grid" && !cfg.visual) return "no visual section in the config";
  return undefined;
}

/** Deterministic plan from detected stack + config. Used as baseline and as the fallback when no LLM is configured. */
export function deterministicPlan(stack: StackReport, cfg: QaConfig, opts: { zap?: boolean } = {}): Plan {
  const steps: PlanStep[] = [];
  const notes: string[] = [];
  const unsupported = stack.languages.filter((l) => l.startsWith("unsupported:")).map((l) => `${l.slice(12)}: stack not supported in this release; not tested`);
  const add = (tool: ToolName, rationale: string, args: Record<string, unknown> = {}, timeout_s = 180) => steps.push({ id: `s${steps.length + 1}`, tool, args, rationale, timeout_s });
  if (stack.supported) add("static_scan", `Repository manifests detected (${stack.evidence.join(", ")}); scan source for dangerous patterns.`, {}, 120);
  const scripts = ALLOWED_SCRIPTS.filter((s) => s in stack.scripts);
  if (scripts.length) add("project_scripts", `Existing scripts found: ${scripts.join(", ")}.`, { scripts: [...scripts], timeout_s: 120 }, 300);
  add("security_baseline", "Passive security baseline first, per policy.", opts.zap ? { zap: true } : {}, opts.zap ? 300 : 60);
  if (cfg.api.length) add("api_checks", `${cfg.api.length} configured API expectation(s).`, {}, 60);
  if (cfg.routes.length || cfg.workflows.length) add("playwright_browser", `${cfg.routes.length} route(s), ${cfg.workflows.length} workflow(s) configured.`, {}, Math.min(1800, 120 + 90 * cfg.workflows.length + 60 * cfg.routes.length)); // scales with the number of test cases; slow backends need minutes per flow
  if (cfg.visual) { const v = cfg.visual, n = (v.routes ?? cfg.routes).length * ((v.targets ?? v.browsers)?.length ?? 3) * (v.viewports?.length ?? 3); add("visual_grid", `${n} screenshot(s): ${(v.routes ?? cfg.routes).length} route(s) x ${(v.targets ?? v.browsers)?.length ?? 3} browser(s) x ${v.viewports?.length ?? 3} width(s).`, {}, Math.min(1800, 120 + 15 * n)); }
  if (!stack.supported) notes.push("No supported stack detected; only target-level checks are planned.");
  return { stack, steps, planner: "deterministic", notes, unsupported };
}

/** Ask the Python LLM agent to choose/reorder catalog tools via tool calling. Falls back to deterministic if unavailable or invalid. */
export function proposePlan(stack: StackReport, cfg: QaConfig, opts: { zap?: boolean } = {}): Plan {
  const base = deterministicPlan(stack, cfg, opts);
  if (!llmConfigured()) { base.notes.push(`${llmNote()} Deterministic plan used.`); return base; }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const py = process.env.QA_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  const r = spawnSync(py, ["-I", path.join(here, "../../../ai/agent.py"), "plan"], { input: JSON.stringify({ stack, candidate_steps: base.steps, catalog: CATALOG }), encoding: "utf8", timeout: llmTimeoutMs() });
  if (r.status !== 0) { base.notes.push(`LLM planner failed (${(r.stderr || "").slice(0, 200)}); deterministic plan used.`); return base; }
  try {
    const out = JSON.parse(r.stdout) as { steps: PlanStep[]; notes?: string[] };
    // The model may only ORDER the deterministic steps: tools outside the base plan are dropped, and args/timeouts
    // always come from the deterministic plan, so a model can never shorten a time limit or change coverage.
    const picked: PlanStep[] = [];
    for (const s of out.steps.slice(0, MAX_STEPS)) { const b = base.steps.find((x) => x.tool === s.tool); if (b && !validateStep(s, cfg, stack) && !picked.some((x) => x.tool === s.tool)) picked.push({ ...b, rationale: s.rationale }); }
    const valid = picked;
    if (!valid.length) { base.notes.push("LLM plan had no valid steps; deterministic plan used."); return base; }
        // Coverage floor: the model may reorder and re-word steps but may never remove a check the deterministic plan selected.
    for (const b of base.steps) if (!valid.some((s) => s.tool === b.tool)) { valid.push(b); out.notes = [...(out.notes ?? []), `model omitted ${b.tool}; restored by coverage policy`]; }
    return { ...base, steps: valid.map((s, i) => ({ ...s, rationale: cleanRationale(s.rationale), id: `s${i + 1}` })), planner: "llm", notes: [...(out.notes ?? []), "Steps validated against the approved catalog; arguments and time limits are fixed by the deterministic plan."] };
  } catch (e) { base.notes.push(`LLM plan unparsable; deterministic plan used.`); return base; }
}

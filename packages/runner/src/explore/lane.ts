import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

/**
 * The Browser Use lane (WICE, optional autonomous lane): an open-ended goal ("complete this multi-step form", a
 * free-text item of the user's test plan) handed to Browser Use, which drives its own headless browser step by step
 * with the run's model (DeepSeek through OpenCode Go). It runs as a Python process (ai/browser_use_lane.py) in the
 * environment ai/.venv (or QA_BROWSER_USE_PYTHON).
 *
 * Guardrails live in the lane: only the site's own domain, payment providers prohibited, private addresses blocked, and
 * a goal text that forbids paying, ordering, deleting and logging out. Its verdict is a subjective oracle: a failure it
 * reports becomes a *suspected* finding unless a deterministic check reproduces it.
 */
export interface LaneResult { ok: boolean; success: boolean | null; done: boolean; result: string | null; steps: number; urls: string[]; errors: string[]; seconds: number; error: string | null }

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
/** The lane's script: ai/browser_use_lane.py, or QA_BROWSER_USE_SCRIPT (tests use a stand-in). */
const scriptPath = () => process.env.QA_BROWSER_USE_SCRIPT ?? path.join(ROOT, "ai", "browser_use_lane.py");
/** The lane's Python: QA_BROWSER_USE_PYTHON, else ai/.venv's. Undefined when neither exists (the lane is then off). */
export function lanePython(): string | undefined {
  if (process.env.QA_BROWSER_USE === "0") return undefined;
  const p = process.env.QA_BROWSER_USE_PYTHON ?? path.join(ROOT, "ai", ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return fs.existsSync(p) && fs.existsSync(scriptPath()) ? p : undefined;
}
/** The lane runs only when its Python exists and a model is configured. */
export const laneAvailable = () => !!lanePython() && !!process.env.QA_LLM_BASE_URL && !!process.env.QA_LLM_MODEL;

/** Runs one goal; never throws (a failure is a result with ok=false). */
type State = { cookies?: Parameters<import("playwright").BrowserContext["addCookies"]>[0]; origins?: { origin: string; localStorage: { name: string; value: string }[] }[] };
const freePort = () => new Promise<number>((res, rej) => { const s = net.createServer(); s.on("error", rej); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

/**
 * A browser for the lane that carries the run's signed-in session (Browser Use 1.0 takes no storage state): a local
 * Chromium with the run's cookies and local storage, which Browser Use attaches to over CDP. Closed after the goal.
 */
async function sessionBrowser(state: State) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-lane-")), port = await freePort();
  const ctx = await chromium.launchPersistentContext(dir, { headless: true, viewport: { width: 1440, height: 900 }, args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"] });
  if (state.cookies?.length) await ctx.addCookies(state.cookies).catch(() => {});
  const ls = (state.origins ?? []).filter((x) => x.localStorage?.length);
  if (ls.length) await ctx.addInitScript((all: { origin: string; localStorage: { name: string; value: string }[] }[]) => {
    const mine = all.find((x) => x.origin === location.origin);
    if (mine) for (const { name, value } of mine.localStorage) { try { if (localStorage.getItem(name) === null) localStorage.setItem(name, value); } catch { /* storage blocked */ } }
  }, ls);
  return { cdpUrl: `http://127.0.0.1:${port}`, close: async () => { await ctx.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); } };
}

export async function runGoal(goal: string, o: { startUrl: string; allowedDomains: string[]; maxSteps?: number; timeoutS?: number; signal?: AbortSignal; storageState?: unknown }): Promise<LaneResult> {
  const py = lanePython();
  const fail = (error: string): LaneResult => ({ ok: false, success: null, done: false, result: null, steps: 0, urls: [], errors: [], seconds: 0, error });
  if (!py) return fail("the Browser Use lane is not installed (ai/.venv) or is turned off (QA_BROWSER_USE=0)");
  const effort = (process.env.QA_LLM_REASONING_EFFORT ?? "").toLowerCase() === "auto" ? (process.env.QA_LLM_EFFORT_LEVELS ?? "low,high,max").split(",")[1]?.trim() : process.env.QA_LLM_REASONING_EFFORT;
  const task: Record<string, unknown> = { goal, start_url: o.startUrl, allowed_domains: o.allowedDomains, max_steps: o.maxSteps ?? 15, timeout_s: o.timeoutS ?? 240,
    model: process.env.QA_LLM_MODEL, base_url: process.env.QA_LLM_BASE_URL, reasoning_effort: effort || null, executable_path: chromium.executablePath() };
  const shared = o.storageState ? await sessionBrowser(o.storageState as State).catch(() => undefined) : undefined;
  if (shared) Object.assign(task, { cdp_url: shared.cdpUrl });
  const result = await new Promise<LaneResult>((resolve) => {
    const child = spawn(py, ["-I", scriptPath()], { cwd: path.dirname(scriptPath()), env: { ...process.env, PYTHONIOENCODING: "utf-8", ANONYMIZED_TELEMETRY: "false", BROWSER_USE_NO_UPDATE_CHECK: "1" }, windowsHide: true });
    let out = "", err = "";
    const kill = setTimeout(() => child.kill(), ((o.timeoutS ?? 240) + 60) * 1000);
    o.signal?.addEventListener("abort", () => child.kill(), { once: true });
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    child.on("close", () => {
      clearTimeout(kill);
      try { resolve(JSON.parse(out.trim().split("\n").pop() ?? "") as LaneResult); }
      catch { resolve(fail(`the lane gave no result${err ? `: ${err.replace(/\s+/g, " ").slice(-300)}` : ""}`)); }
    });
    child.stdin.end(JSON.stringify(task));
  });
  await shared?.close();
  return result;
}

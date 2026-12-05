// Runs every AI job the app has once against the configured model (.env), on the local demo shop, and reports each
// one: passed or failed, the HTTP error if any, time, and which model answered. Stays inside the free-tier limits
// (QA_LLM_RPM / _TPM / _RPD; set REDIS_URL to share the count with a running API and worker).
// usage: npm run ai:smoke
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import { aiTiers, chatJson, chatStream, closeQuota, type AiCall } from "@qa/ai/client.ts";
import { observe, planChecks, runGoal, smallShot, summarize, type AgentContext, type AgentReport } from "@qa/runner/agent.ts";
import { aiSuggestions, reviewPage } from "@qa/runner/uireview.ts";
import { NAME_SHIM } from "@qa/runner/discovery/discover.ts";

try { if (fs.existsSync(".env")) process.loadEnvFile(".env"); } catch (e) { console.error("could not read .env:", (e as Error).message); }
const t = aiTiers();
if (!t.vision) { console.error("No AI model is configured (QA_LLM_BASE_URL / QA_LLM_MODEL)."); process.exit(1); }
console.log(`model: ${t.vision}${t.fast ? ` (text: ${t.fast})` : ""}\n`);

const PORT = 4019, base = `http://127.0.0.1:${PORT}`;
const demo = spawn(process.execPath, ["demo-app/server.js"], { env: { ...process.env, PORT: String(PORT) }, stdio: "ignore", windowsHide: true });
for (let i = 0; i < 50; i++) { try { await fetch(base); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }

const rows: { job: string; ok: boolean; ms: number; detail: string; calls: AiCall[] }[] = [];
const httpOf = (m: string) => /HTTP (\d{3})/.exec(m)?.[1] ?? (/not reachable/.test(m) ? "unreachable" : /JSON|Unexpected token/.test(m) ? "bad JSON" : "error");
async function job(name: string, fn: (log: AiCall[]) => Promise<string>) {
  const log: AiCall[] = [], t0 = Date.now();
  try { const d = await fn(log); rows.push({ job: name, ok: true, ms: Date.now() - t0, detail: d, calls: log }); }
  catch (e) { const m = (e as Error).message ?? String(e); rows.push({ job: name, ok: false, ms: Date.now() - t0, detail: `${httpOf(m)}: ${m.replace(/\s+/g, " ").slice(0, 140)}`, calls: log }); }
  const r = rows.at(-1)!;
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${name.padEnd(38)} ${String(r.ms).padStart(6)} ms  ${r.detail.slice(0, 110)}`);
}

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.addInitScript(NAME_SHIM);
await page.goto(`${base}/shop`, { waitUntil: "networkidle" });
const shot = (await smallShot(page))!;
const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
const report = (): AgentReport => ({ used: true, calls: 0, dropped: [], plannedChecks: [], goals: [] });
const ctx = (r: AgentReport): AgentContext => ({ page, target: new URL(base), onSite: (u) => u.startsWith(base), step: () => {}, checkpoint: async () => {}, deadline: Date.now() + 300_000, report: r, lastTarget: () => {} });

try {
  await job("structured answer, text only", async (log) => (await chatJson<{ answer: string }>("Answer in JSON.", 'Name one fruit. Reply {"answer": "..."}.', schema, undefined, undefined, { log, kind: "smoke text" })).answer);
  await job("structured answer, with a screenshot", async (log) => (await chatJson<{ answer: string }>("Answer in JSON.", 'What kind of page is this screenshot? Reply {"answer": "..."} in a few words.', schema, [{ data: shot, type: "image/jpeg" }], undefined, { log, kind: "smoke image" })).answer);
  await job("chat reply, streamed, text only", async (log) => { let n = 0; const out = await chatStream("You are a QA assistant.", [], "In one sentence: what is a smoke test?", [], () => n++, { log }); return `${n} pieces: ${out.slice(0, 80)}`; });
  await job("chat reply, streamed, with a screenshot", async (log) => { let n = 0; const out = await chatStream("You are a QA assistant.", [], "Describe this page in one sentence.", [{ data: shot, type: "image/jpeg" }], () => n++, { log }); return `${n} pieces: ${out.slice(0, 80)}`; });
  await job("plan extra checks for the site", async () => { const r = report(); const checks = await planChecks(ctx(r), ["public"], { obs: await observe(page), shot }); return `${checks.length} check(s): ${checks.join(" | ").slice(0, 90)}`; });
  await job("AI task: open a product, add it to the cart", async () => {
    const r = report(); await page.goto(`${base}/shop`, { waitUntil: "networkidle" });
    const g = await runGoal(ctx(r), { id: "t1", kind: "task", text: "Open the first product's page and add it to the cart", origin: "plan" });
    if (g.outcome !== "done") throw new Error(`outcome ${g.outcome}: ${g.reason}`);
    return `done in ${g.steps.length} step(s), ${r.calls} model call(s)`;
  });
  await job("AI check (verdict): products are listed", async () => {
    const r = report(); await page.goto(`${base}/shop`, { waitUntil: "networkidle" });
    const g = await runGoal(ctx(r), { id: "v1", kind: "verify", text: "The shop page lists products with their prices", origin: "plan" });
    if (!["pass", "fail", "unclear"].includes(g.outcome)) throw new Error(`outcome ${g.outcome}: ${g.reason}`);
    return `verdict ${g.outcome} (${g.reason.slice(0, 60)})`;
  });
  await job("UI review with suggestions", async (log) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-smoke-ui-"));
    try {
      const p = await reviewPage(page, "shop", dir, 1, [], { ai: true, deadline: Date.now() + 120_000 });
      const before = p.suggestions.length;
      await aiSuggestions(p, dir, [], Date.now() + 120_000, { log });
      const byAi = p.suggestionsBy.filter((x) => x !== "rules").length;
      if (!byAi && !log.some((c) => c.ok)) throw new Error(log.length ? "the model call failed" : "no model call was made");
      return `${byAi} AI suggestion(s) (plus ${before} from rules)${byAi ? `: ${p.suggestions.at(-1)!.slice(0, 60)}` : ""}`;
    }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  await job("run summary", async () => { const r = report(); await summarize(r, { host: "127.0.0.1", pages: 3, requests: 42, defects: [{ title: "HTTP 500 on /api/users/3", detail: "TypeError in users.js" }] }); if (r.summarySource !== "ai") throw new Error(`summary written by ${r.summarySource ?? "nobody"} (the model did not answer)`); return (r.summary ?? "").slice(0, 90); });
} finally { await browser.close(); demo.kill(); await closeQuota(); }

const calls = rows.flatMap((r) => r.calls), failed = rows.filter((r) => !r.ok);
const byStatus = failed.reduce<Record<string, number>>((a, r) => { const k = r.detail.split(":")[0]; a[k] = (a[k] ?? 0) + 1; return a; }, {});
console.log(`\n${rows.length - failed.length} of ${rows.length} AI jobs passed${failed.length ? `; failures by cause: ${Object.entries(byStatus).map(([k, v]) => `${k} x${v}`).join(", ")}` : ""}`);
const models = [...new Set(calls.map((c) => c.model).filter(Boolean))];
if (calls.length) console.log(`${calls.length} model call(s) logged, answered by: ${models.join(", ") || "-"}; slowest ${Math.max(...calls.map((c) => c.ms))} ms`);
process.exit(failed.length ? 1 : 0);

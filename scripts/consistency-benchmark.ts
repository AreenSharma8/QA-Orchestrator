/**
 * Consistency benchmark: the real run pipeline (liveRun → defect registry) five times on the same generated site,
 * then once on a modified copy (seeded bugs fixed, one new bug). Writes docs/CONSISTENCY_BENCHMARK.md.
 *
 *   TEST_DATABASE_URL=postgres://…/qa_test npx tsx scripts/consistency-benchmark.ts [runs=5]
 *
 * Uses its own database (<TEST_DATABASE_URL>_bench), reset at the start; never the app's database.
 * No AI model is used, so every difference between runs comes from the engine itself.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { startWiceSite } from "../tests/fixtures/wice-site.ts";
import { resetAppSchema } from "../tests/db-reset.ts";

const BASE = process.env.TEST_DATABASE_URL;
if (!BASE || !/qa_test/.test(BASE)) { console.error("Set TEST_DATABASE_URL to the test database (qa_test), never the app's database."); process.exit(2); }
const RUNS = Number(process.argv[2] ?? 5);
const u = new URL(BASE), name = `${u.pathname.slice(1)}_bench`;
const admin = new pg.Client({ connectionString: BASE }); await admin.connect();
if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
await admin.end();
u.pathname = `/${name}`; process.env.DATABASE_URL = u.toString();
process.env.QA_ALLOW_PRIVATE = "1";
for (const k of ["QA_LLM_BASE_URL", "QA_LLM_MODEL", "QA_BROWSER_USE"]) delete process.env[k];

const dbm = await import("../packages/data/src/db.ts");
const reg = await import("../packages/data/src/registry.ts");
const { checkConsistency } = await import("../packages/data/src/consistency.ts");
const { liveRun } = await import("../packages/runner/src/live-run.ts");
const { PROFILES } = await import("../packages/core/src/profiles.ts");
const { DEFAULT_MODULES } = await import("../packages/core/src/modules.ts");
await resetAppSchema(dbm.db()); await dbm.migrate();
await dbm.db().query("INSERT INTO app_workspaces(id, name) VALUES ('ws_bench','Benchmark')");

const site = await startWiceSite({ pages: 30 });
const host = new URL(site.url).hostname;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "qa-bench-"));
interface Row { run: string; label: string; ms: number; outcome: string; signIn: string; pages: number; raw: number; seen: string[]; active: number; bySev: string; t: { new: number; persistent: number; resolved: number; reopened: number }; consistent: string; statuses: Record<string, string> }
const rows: Row[] = [];

async function one(i: number, label: string) {
  site.hits.clear(); // the flaky page behaves the same way in every run
  const sid = `bench_${i}`, outDir = path.join(root, sid); fs.mkdirSync(outDir, { recursive: true });
  await dbm.db().query("INSERT INTO app_test_sessions(id, workspace_id, target_url, state) VALUES ($1,'ws_bench',$2,'running')", [sid, `${site.url}/`]);
  const t0 = Date.now();
  const summary = await liveRun({
    target: `${site.url}/`, outDir, profile: PROFILES[0], workspaceId: "ws_bench", deadline: Date.now() + 20 * 60_000,
    plan: { flows: ["explore"], allowPlaceOrder: false, allowSignup: true, authorizedBy: "benchmark (local fixture)", host, scanProfile: "standard", modules: [...DEFAULT_MODULES] },
    isCancelled: async () => false, emit: () => {},
  });
  const ms = Date.now() - t0;
  const r = await reg.reconcileRun({ workspaceId: "ws_bench", project: host, sessionId: sid, outDir, scanProfile: "standard", modules: [...DEFAULT_MODULES] });
  const cc = checkConsistency(outDir);
  const raw = JSON.parse(fs.readFileSync(path.join(outDir, "defects.json"), "utf8")).length;
  const g = (() => { try { return JSON.parse(fs.readFileSync(path.join(outDir, "explore", "graph.json"), "utf8")); } catch { return {}; } })();
  rows.push({ run: sid, label, ms, outcome: summary.outcome, signIn: g.signIn ? (g.signIn.ok ? "yes" : `no (${String(g.signIn.note ?? "").slice(0, 60)})`) : "—", pages: g.survey?.siteMap?.pages?.length ?? 0, raw, seen: r.rows.filter((x) => x.seenThisRun).map((x) => x.bug).sort(), active: r.counts.active,
    bySev: Object.entries(r.counts.bySeverity).filter(([, n]) => n).map(([s, n]) => `${n} ${s.toLowerCase()}`).join(", ") || "none",
    t: r.counts.thisRun, consistent: cc.ok ? `yes (${cc.checks} checks)` : `NO: ${cc.failures.slice(0, 2).join("; ")}`,
    statuses: Object.fromEntries(r.rows.map((x) => [`${x.bug} ${x.title.slice(0, 60)}`, `${x.status}${x.seenThisRun ? "" : " (not seen)"}`])) });
  console.log(`${label}: ${(ms / 1000).toFixed(0)} s, ${raw} raw findings, ${r.rows.filter((x) => x.seenThisRun).length} unique seen, ${r.counts.active} active, consistency ${cc.ok}`);
}

try {
  for (let i = 1; i <= RUNS; i++) await one(i, `Run ${i} (same site)`);
  site.settings.fixed = true; site.settings.regression = true;
  await one(RUNS + 1, `Run ${RUNS + 1} (seeded bugs fixed, one new bug)`);
} finally { site.close(); }

const same = rows.slice(0, RUNS), ids = same.map((r) => r.seen.join(" ")), actives = same.map((r) => r.active);
const stableIds = ids.every((x) => x === ids[0]), stableActive = actives.slice(1).every((x) => x === actives[1]);
const last = rows.at(-1)!;
const finalRows = await reg.projectRegistry("ws_bench", host);
const md = `# Consistency benchmark

Generated ${new Date().toISOString()} by \`scripts/consistency-benchmark.ts\`: the real run pipeline (\`liveRun\` → defect registry)
on a generated 30-page shop with seeded bugs (\`tests/fixtures/wice-site.ts\`), scan profile *standard*, the seven default testing modules (functional, performance, API, visual, accessibility, SEO, cross-browser; the grid runs in the worker and is not part of this benchmark), no AI model
(every difference comes from the engine). ${RUNS} runs on the identical site, then one run after the site changed
(seeded bugs fixed, a new page answering 503).

## Result

| Check | Result |
|---|---|
| Same unique defects (same BUG ids) in all ${RUNS} identical runs | ${stableIds ? "**yes**" : "**no**"} |
| Same active count in runs 2–${RUNS} (steady state) | ${stableActive ? `**yes** (${actives[1]})` : `**no** (${actives.join(", ")})`} |
| Active count, run 1 → run 2 | ${actives[0]} → ${actives[1]} ${actives[0] === actives[1] ? "(unchanged)" : "(by design: a finding that was seen but not independently confirmed in run 1 becomes OPEN when run 2 sees it again)"} |
| No new defects after run 1 on the unchanged site | ${same.slice(1).every((r) => r.t.new === 0) ? "**yes**" : `**no** (${same.slice(1).map((r) => r.t.new).join(", ")})`} |
| Report consistency check passed in every run | ${rows.every((r) => r.consistent.startsWith("yes")) ? "**yes**" : "**no**"} |
| Modified site: the new bug is detected as new | ${last.t.new > 0 ? `**yes** (${last.t.new} new)` : "**no**"} |
| Modified site: fixed bugs are resolved (re-checked, not seen) | ${last.t.resolved > 0 ? `**yes** (${last.t.resolved} resolved)` : "**no**"} |

## Runs

| Run | Time | Outcome | Signed in | Pages | Raw findings | Unique defects seen | Active (by severity) | New / still present / resolved / reopened | Consistency |
|---|---|---|---|---|---|---|---|---|---|
${rows.map((r) => `| ${r.label} | ${(r.ms / 1000).toFixed(0)} s | ${r.outcome} | ${r.signIn} | ${r.pages} | ${r.raw} | ${r.seen.length} | ${r.active} (${r.bySev}) | ${r.t.new} / ${r.t.persistent} / ${r.t.resolved} / ${r.t.reopened} | ${r.consistent} |`).join("\n")}

## Registry after the last run

| ID | Severity | Status | Defect |
|---|---|---|---|
${finalRows.map((r) => `| ${r.bug} | ${r.severity} | ${r.status} | ${r.title.replace(/\|/g, "/").slice(0, 110)} |`).join("\n")}
${stableIds ? "" : `\n## Differences between identical runs\n\n${same.map((r) => `- ${r.label}: ${r.seen.join(", ")}`).join("\n")}\n`}`;
fs.writeFileSync(path.resolve("docs/CONSISTENCY_BENCHMARK.md"), md);
console.log(md);
await dbm.closeDb();
console.log(`run folders kept in ${root}`);
process.exit(0);

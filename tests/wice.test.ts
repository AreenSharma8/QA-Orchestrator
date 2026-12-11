import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, request, type Browser } from "playwright";
import { startWiceSite, type WiceSite } from "./fixtures/wice-site.ts";
import { Classifier } from "@qa/runner/explore/classify.ts";
import { exploreGraph } from "@qa/runner/explore/crawl.ts";
import { TestData } from "@qa/runner/explore/data.ts";
import { buildReport, reportMarkdown } from "@qa/runner/explore/report.ts";
import { writeSurveyFiles, type PreviousPage } from "@qa/runner/explore/survey.ts";
import { Manager } from "@qa/runner/explore/manager.ts";
import { parsePlan } from "@qa/runner/explore/plan.ts";
import type { SiteProfile } from "@qa/runner/explore/journey.ts";
import type { ExploreGraph } from "@qa/runner/explore/graph.ts";

/**
 * WICE end to end on a generated 30-page site with seeded bugs, 4 worker lanes:
 * discovery (sitemap, links, templates, shared components, lazy content), axe-core, test cases with oracles and
 * priorities, a supplied plan (one item matched, one blocked), independent verification (confirmed / suspected /
 * not reproduced), regression tests that fail on the buggy site and pass on the fixed one, the readable test plan,
 * the coverage ledger; then a second run that reuses the unchanged pages and inspects the changed one again.
 */
let site: WiceSite, browser: Browser, g1: ExploreGraph, g2: ExploreGraph;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-wice-"));
const profile: SiteProfile = { site: "127.0.0.1", requireSignIn: ["/", "/catalog", "/account"], journey: [], exploreRest: false, file: path.join(tmp, "127.0.0.1.yaml") };
const saved: Record<string, string | undefined> = {};
const envKeys = ["QA_LLM_BASE_URL", "QA_LLM_MODEL", "QA_BROWSER_USE_PYTHON", "QA_BROWSER_USE_SCRIPT", "QA_BROWSER_USE"];

async function run(o: { previous?: PreviousPage[]; out: string; seed: number }) {
  const p = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  try {
    return await exploreGraph(p, `${site.url}/login`, {
      classifier: new Classifier({ model: false }), data: new TestData({ seed: o.seed }), signIn: { mode: "signup" }, site: profile, survey: true, logoutAtEnd: false,
      evidenceDir: path.join(o.out, "evidence"), regressionDir: path.join(o.out, "regression"), workers: 4, maxPages: 40, verifyMs: 120_000, maxMinutes: 10,
      openContext: async (oc) => { const c = await browser.newContext({ viewport: { width: 1366, height: 850 }, ...(oc.storageState ? { storageState: oc.storageState as never } : {}) }); return { page: await c.newPage(), close: () => c.close() }; },
      plan: parsePlan(planFile), previousPages: o.previous,
    });
  } finally { await p.close(); }
}
const planFile = path.join(tmp, "plan.csv");

before(async () => {
  for (const k of envKeys) saved[k] = process.env[k];
  // A stand-in Browser Use lane (no model calls): it reports that the goal was not reached.
  const stub = path.join(tmp, "lane_stub.py");
  fs.writeFileSync(stub, `import json,sys\nsys.stdin.read()\nprint(json.dumps({"ok":True,"success":False,"done":True,"result":"The message could not be sent: the button did nothing","steps":3,"urls":[],"errors":[],"seconds":1,"error":None}))\n`);
  const py = spawnSync("python", ["-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
  Object.assign(process.env, { QA_LLM_BASE_URL: "http://127.0.0.1:9/v1", QA_LLM_MODEL: "stub", QA_BROWSER_USE_PYTHON: py, QA_BROWSER_USE_SCRIPT: stub });
  delete process.env.QA_BROWSER_USE;
  fs.writeFileSync(planFile, `title,page,expected,priority\n"Send a message from the contact form",/contact,"the message is sent",95\n"Check the loyalty page",/loyalty,"points are shown",80\n`);
  site = await startWiceSite({ pages: 30 }); browser = await chromium.launch();
  g1 = await run({ out: path.join(tmp, "run1"), seed: 21 });
  // The second run: the home page changed; everything else is the same.
  site.settings.headline = "Welcome back to Shopwise";
  const prev: PreviousPage[] = (g1.survey?.pagesToSave ?? []).map((x) => ({ ...x, since: new Date().toISOString(), runId: "run1" }));
  g2 = await run({ previous: prev, out: path.join(tmp, "run2"), seed: 22 }); // a new account (the first one exists)
});
after(async () => { await browser?.close(); site?.close(); for (const k of envKeys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } fs.rmSync(tmp, { recursive: true, force: true }); });

const caseOf = (g: ExploreGraph, re: RegExp) => g.survey!.cases.find((c) => re.test(`${c.type} ${c.title}`));
const findingOf = (g: ExploreGraph, re: RegExp) => g.findings!.find((f) => re.test(`${f.check} ${f.description}`));

test("discovery: sitemap and links, page ids, one template inspected twice and light-checked after, shared header and footer, lazy cards", () => {
  const m = g1.survey!.siteMap!;
  const paths = m.pages.map((p) => p.path);
  for (const p of ["/", "/catalog", "/about", "/contact", "/account", "/docs/1"]) assert.ok(paths.includes(p), p);
  assert.ok(m.sources!.sitemap > 0, "pages came from the sitemap");
  assert.equal(new Set(paths).size, paths.length, "each page once");
  assert.ok(m.pages.every((p) => /^PAGE_\d{3}$/.test(p.pageId ?? "")), "page ids");
  const t = m.templates!.find((x) => x.pattern === "/product/:id")!;
  assert.ok(t && t.inspected.length === 2 && t.light >= 1, JSON.stringify(m.templates));
  const header = m.components!.find((c) => c.kind === "header")!, footer = m.components!.find((c) => c.kind === "footer")!;
  assert.ok(header.pages.length >= 5 && footer.pages.length >= 5, "shared header and footer, stored once");
  assert.ok(m.edges!.some((e) => e.rel === "NAVIGATES_TO") && m.edges!.some((e) => e.rel === "CONTAINS"));
  const cat = m.pages.find((p) => p.path === "/catalog")!;
  assert.ok(cat.cardGroups[0].count > 8, `the cards loaded on scroll are found (${cat.cardGroups[0].count})`);
  assert.equal(g1.survey!.agents!.laneCount, 4);
});

test("accessibility: axe-core finds the image without alt text and the field without a label; each case has an oracle and a priority", () => {
  assert.ok(caseOf(g1, /^a11y image-alt .* on \/about/), "image-alt on /about");
  assert.ok(caseOf(g1, /^a11y label .* on \/contact/), "label on /contact");
  for (const c of g1.survey!.cases) { assert.ok(c.oracle && c.priority !== undefined && c.feature && c.decision, c.id); }
  assert.ok((caseOf(g1, /profile_shows_account/)!.priority ?? 0) > (caseOf(g1, /^contact_link/)!.priority ?? 0), "the account before contact links");
});

test("verification: objective bugs confirmed, the flaky one not reproduced, the Browser Use goal suspected", () => {
  const lab = (re: RegExp) => findingOf(g1, re)?.verification?.label;
  assert.equal(lab(/^link_works .*\/status/), "confirmed");
  assert.equal(lab(/^link_works .*\/old-terms/), "confirmed");
  assert.equal(lab(/^image-alt/), "confirmed");
  assert.equal(lab(/^profile_saves/), "confirmed");
  assert.equal(lab(/^(link_works|page_opens) .*flaky/i), "not_reproduced", JSON.stringify(g1.findings!.filter((f) => /flaky/i.test(f.description ?? "")).map((f) => f.verification)));
  assert.equal(lab(/^goal/), "suspected", "the agent's own verdict is a judgment");
  assert.ok(g1.verification!.confirmed >= 4);
});

test("regression tests: written for confirmed bugs, failing now; they pass once the site is fixed", async () => {
  const kept = (g1.regression ?? []).filter((r) => r.kept && r.file);
  assert.ok(kept.length >= 3, JSON.stringify(g1.regression));
  for (const r of kept) assert.ok(!/password|qa-[a-z0-9]+\+account/i.test(fs.readFileSync(r.file!, "utf8")), "no secrets in the file");
  // Against the fixed site (signed in with a fresh account's session), every kept test passes.
  site.settings.fixed = true;
  try {
    const api = await request.newContext({ baseURL: site.url });
    await api.post("/api/signup", { data: { name: "Fix Check", email: "fix@check.test", password: "Fix-Check-123!" } });
    await api.post("/api/login", { data: { email: "fix@check.test", password: "Fix-Check-123!" } });
    const state = path.join(tmp, "state.json"); fs.writeFileSync(state, JSON.stringify(await api.storageState())); await api.dispose();
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); fs.mkdirSync(path.join(root, ".qa"), { recursive: true });
    const work = fs.mkdtempSync(path.join(root, ".qa", "fixed-check-"));
    try {
      for (const r of kept) fs.copyFileSync(r.file!, path.join(work, path.basename(r.file!)));
      const report = path.join(work, "report.json");
      fs.writeFileSync(path.join(work, "playwright.config.ts"), `export default { testDir: ".", timeout: 30000, workers: 4, reporter: [["json", { outputFile: ${JSON.stringify(report)} }]] };\n`);
      await new Promise<void>((res) => spawn(process.execPath, [createRequire(import.meta.url).resolve("@playwright/test/cli"), "test", "--config", path.join(work, "playwright.config.ts")], { cwd: work, env: { ...process.env, QA_STORAGE_STATE: state } }).on("close", () => res()));
      const rep = JSON.parse(fs.readFileSync(report, "utf8")) as { stats: { expected: number; unexpected: number } };
      assert.deepEqual([rep.stats.expected, rep.stats.unexpected], [kept.length, 0], "every regression test passes on the fixed site");
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  } finally { site.settings.fixed = false; }
});

test("a supplied test plan: the matched case runs first with its priority, the unmatched one is blocked", () => {
  const plan = caseOf(g1, /^goal Send a message/)!;
  assert.equal(plan.source, "plan"); assert.ok((plan.priority ?? 0) >= 95);
  assert.deepEqual(g1.survey!.blocked!.map((b) => [b.item.title, b.reason]), [["Check the loyalty page", "the page /loyalty was not found on the site"]]);
});

test("files and report: the readable test plan (Arrange / Act / Assert by feature), the ledger, confirmed bugs apart from the rest", () => {
  const dir = path.join(tmp, "files");
  const written = writeSurveyFiles(dir, g1.survey);
  assert.ok(written.includes("test-plan.md") && written.includes("plan-blocked.json"));
  const plan = fs.readFileSync(path.join(dir, "test-plan.md"), "utf8");
  for (const s of ["- **Arrange:**", "- **Act:**", "- **Assert:**", "## Accessibility", "objective"]) assert.ok(plan.includes(s), s);
  const r = buildReport(g1), md = reportMarkdown(r);
  assert.ok(r.ledger && r.ledger.findings.confirmed === g1.verification!.confirmed && r.ledger.tests.planned === g1.survey!.cases.length);
  for (const s of ["## Coverage ledger", "## Findings that are not confirmed bugs", "## Confirmed bugs", "## Regression tests"]) assert.ok(md.includes(s), s);
});

test("second run: unchanged pages are reused (not inspected again), the changed home page is inspected again, passing cases skipped", () => {
  const m = g2.survey!.siteMap!;
  const reused = m.pages.filter((p) => p.reused).map((p) => p.path);
  assert.ok(reused.includes("/about") && reused.includes("/contact"), `reused: ${reused.join(", ")}`);
  assert.ok(!m.pages.find((p) => p.path === "/")!.reused, "the changed home page");
  assert.ok(g1.survey!.siteMap!.pages.filter((p) => !p.light).every((p) => p.aria), "each inspected page keeps its ARIA structure hash");
  assert.ok(g2.survey!.cases.some((c) => c.decision?.outcome === "REINSPECT" && c.page === "/"));
  assert.ok(g2.survey!.cases.some((c) => c.decision?.outcome === "SKIP"), "passing low-risk cases on unchanged pages are skipped");
  assert.ok(g2.survey!.cases.filter((c) => c.decision?.outcome === "SKIP").every((c) => (c.priority ?? 0) < 70), "critical cases always run");
  // A reused page still re-checks the rules it broke: the known issue is reported again, not dropped.
  assert.ok(caseOf(g2, /^a11y image-alt .* on \/about/), "image-alt on the reused /about is still reported");
  assert.ok(g2.findings!.some((f) => f.playbook === "a11y" && f.check === "image-alt"), "and it is a finding of the second run");
});

test("manager: lanes run at the same time, duplicate tasks are dropped, work left at the deadline is deferred", async () => {
  const p = await browser.newPage();
  try {
    const m = new Manager({ main: p, lanes: 3, deadline: Date.now() + 60_000, openLane: async () => ({ page: p, close: async () => {} }) });
    const t0 = Date.now();
    for (let i = 0; i < 6; i++) m.submit({ id: `t${i}`, kind: "test", label: `t${i}`, priority: i, run: () => new Promise((r) => setTimeout(r, 300)) });
    assert.equal(m.submit({ id: "t1", kind: "test", label: "dup", priority: 9, run: async () => {} }), false);
    const s = await m.drain();
    assert.equal(s.done, 6); assert.ok(Date.now() - t0 < 6 * 300, `in parallel (${Date.now() - t0} ms)`);
    const m2 = new Manager({ main: p, lanes: 1, deadline: Date.now() + 400 });
    for (let i = 0; i < 4; i++) m2.submit({ id: `u${i}`, kind: "test", label: `u${i}`, priority: 0, run: () => new Promise((r) => setTimeout(r, 300)) });
    const s2 = await m2.drain();
    assert.ok(s2.deferred >= 2 && s2.done + s2.deferred === 4, JSON.stringify(s2));
  } finally { await p.close(); }
});

test("plan intake: CSV, JSON, YAML and Markdown", () => {
  const f = (name: string, text: string) => { const x = path.join(tmp, name); fs.writeFileSync(x, text); return parsePlan(x); };
  assert.deepEqual(f("p.json", JSON.stringify([{ title: "A", page: "/a", steps: "open → click" }]))[0], { title: "A", page: "/a", steps: ["open", "click"], expected: undefined, priority: undefined, type: undefined, target: undefined });
  assert.equal(f("p.yaml", "cases:\n  - title: B\n    page: /b\n    priority: P2\n")[0].priority, 2);
  assert.deepEqual(f("p.md", "# Plan\n- Log in with a wrong password (/login)\n1. Add a product to the cart\nnot a case\n").map((x) => [x.title, x.page]), [["Log in with a wrong password (/login)", "/login"], ["Add a product to the cart", undefined]]);
});

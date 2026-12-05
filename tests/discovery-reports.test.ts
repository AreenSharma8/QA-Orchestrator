import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import pg from "pg";
import { PNG } from "pngjs";
import { resetAppSchema } from "./db-reset.ts";
import { flakeRates, type RunRecord } from "@qa/core/memory.ts";
import { computeScore, SCORE_VERSION } from "@qa/core/score.ts";
import { timelineHtml, type TimelineEvent } from "@qa/core/timeline.ts";
import { flowCatalog, reviewHtml } from "@qa/core/catalog/flows.ts";
import type { ExecutedCheck, Finding } from "@qa/core/types.ts";

/**
 * Phase 7: discovery with an exploration budget, page-state fingerprints, flows and login through the vault; reports
 * with a run timeline (from app_run_events), the visual grid, flake rates, defect fingerprints and a versioned score.
 * The database parts need TEST_DATABASE_URL ("<db>_phase7" is used).
 */

// ---------- a small site: two pages with the same state, a login form, a page behind the login ----------
const PASSWORD = `pw-${crypto.randomBytes(6).toString("hex")}`, EMAIL = "tester@example.com";
let server: http.Server, base = "";
const layout = (body: string) => `<!doctype html><html><head><title>Fixture</title></head><body><nav><a href="/">Home</a> <a href="/login">Log in</a></nav>${body}</body></html>`;
const listing = (name: string) => layout(`<h1>${name}</h1><p>Same controls and links as the other listing.</p><a href="/c">More</a> <button type="button">Sort</button>`);
const pages: Record<string, (q: http.IncomingMessage) => string | [number, Record<string, string>]> = {
  "/": () => layout(`<h1>Home</h1><a href="/a">Shirts</a> <a href="/b">Trousers</a> <a href="/deep">Deep</a> <a href="/account">My account</a>`),
  "/a": () => listing("Shirts"),
  "/b": () => listing("Trousers"),
  "/c": () => layout(`<h1>Only reachable from a listing</h1>`),
  "/deep": () => layout(`<h1>Deep</h1><a href="/deep/1x">next</a>`),
  "/login": () => layout(`<h1>Log in</h1><form method="post" action="/login"><label>Email <input type="email" name="email" required></label><label>Password <input type="password" name="password" required></label><button type="submit">Log in</button></form>`),
  "/account": (q) => (/session=ok/.test(q.headers.cookie ?? "") ? layout(`<h1>Your account</h1><a href="/orders">Orders</a>`) : [302, { location: "/login" }]),
  "/orders": (q) => (/session=ok/.test(q.headers.cookie ?? "") ? layout(`<h1>Orders</h1>`) : [302, { location: "/login" }]),
};
const posted: string[] = [];
before(async () => {
  server = http.createServer((q, s) => {
    const url = (q.url ?? "/").split("?")[0];
    if (q.method === "POST" && url === "/login") {
      let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => {
        const f = new URLSearchParams(b); posted.push(f.get("email") ?? "");
        if (f.get("email") === EMAIL && f.get("password") === PASSWORD) { s.writeHead(302, { location: "/account", "set-cookie": "session=ok; Path=/" }); s.end(); }
        else { s.writeHead(200, { "content-type": "text/html" }); s.end(layout(`<h1>Log in</h1><p role="alert">Wrong email or password</p>`)); }
      });
      return;
    }
    const deep = /^\/deep\/(\d+)x$/.exec(url); // an endless chain of pages: only the budget stops it
    const h = deep ? () => layout(`<h1>Deep ${deep[1]}</h1><a href="/deep/${Number(deep[1]) + 1}x">next</a>`) : pages[url];
    if (!h) { s.writeHead(404); s.end(); return; }
    const r = h(q);
    if (Array.isArray(r)) { s.writeHead(r[0], r[1]); s.end(); return; }
    s.writeHead(200, { "content-type": "text/html" }); s.end(r);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server?.close());

async function discoverFixture(extra: Partial<import("@qa/runner/discovery/discover.ts").DiscoverOptions>) {
  const { discover } = await import("@qa/runner/discovery/discover.ts");
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-p7-disc-"));
  try {
    return await discover({ site: "fixture", baseUrl: base, seeds: [], scope: { allowedHosts: ["127.0.0.1"], allowPrivate: true, authorizedBy: "test" }, outDir, maxPages: 30, maxDepth: 4, explore: false, headed: false, allowHosts: [], ...extra });
  } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
}

test("discovery: same page states are not explored twice; flows; login with credentials from the vault (values never stored)", { timeout: 300_000 }, async () => {
  const inv = await discoverFixture({ credentials: { email: EMAIL, password: PASSWORD, source: "vault (shop-email, shop-password)" }, maxDepth: 2 });
  const out = inv.pages.filter((p) => p.state === "logged-out");
  const a = out.find((p) => p.path === "/a")!, b = out.find((p) => p.path === "/b")!;
  assert.ok(a.fingerprint && a.fingerprint === b.fingerprint, "two listings with the same controls and links share a state fingerprint");
  assert.equal(b.sameAs, "/a", "the second one is recorded as the same state");
  assert.ok(inv.budget!.skippedSameState >= 1);
  assert.notEqual(out.find((p) => p.path === "/")!.fingerprint, a.fingerprint, "different pages have different fingerprints");
  assert.ok(out.some((p) => p.path === "/c"), "the shared link was still followed once");
  // flows
  assert.ok(inv.flows!.some((e) => e.state === "logged-out" && e.from === "/" && e.to === "/a" && e.via === "link" && e.label === "Shirts"), "links are flow steps with their text");
  assert.ok(inv.flows!.some((e) => e.via === "redirect" && e.from === "/account" && e.to === "/login"), "a login redirect is a flow step");
  assert.ok(inv.flows!.some((e) => e.via === "form" && e.from === "/login" && e.to === "/account"), "the login form is a flow step");
  // login through the vault
  assert.equal(inv.credentialSource, "vault (shop-email, shop-password)");
  assert.ok(inv.auth.loggedIn?.ok, inv.auth.loggedIn?.note);
  assert.ok(inv.pages.some((p) => p.state === "logged-in" && p.path === "/orders"), "pages behind the login were discovered");
  assert.ok(!JSON.stringify(inv).includes(PASSWORD), "the password is not in the inventory");
  assert.ok(posted.includes(EMAIL));
  // budget record
  assert.equal(inv.budget!.exhausted, undefined);
  assert.ok(inv.budget!.used.actions > 0 && inv.budget!.used.pages === inv.pages.length);
  // the reviewable flow catalog
  const fc = flowCatalog(inv);
  const toC = fc.journeys.find((j) => j.state === "logged-out" && j.page === "/c")!;
  assert.deepEqual(toC.steps.map((e) => e.to), ["/a", "/c"], "shortest click path from the entry page");
  const orders = fc.journeys.find((j) => j.state === "logged-in" && j.page === "/orders")!;
  assert.equal(orders.steps[0].via, "form", "logged-in journeys start with the login form");
  const html = reviewHtml(inv);
  assert.match(html, /Flow catalog/);
  assert.match(html, /click "Shirts"/);
  assert.match(html, /same state as <code>\/a<\/code>/);
  assert.ok(!html.includes(PASSWORD));
});

test("discovery: the exploration budget stops an endless site and says so", { timeout: 300_000 }, async () => {
  const inv = await discoverFixture({ maxDepth: 50, maxActions: 14 });
  assert.match(inv.budget!.exhausted ?? "", /action budget \(14/);
  assert.ok(inv.budget!.used.actions <= 14, `never more than the budget (${inv.budget!.used.actions})`);
  assert.ok(inv.questions.some((q) => /Exploration stopped early/.test(q)));
  assert.ok(inv.pages.length < 10, `stopped after ${inv.pages.length} pages`);
  const timed = await discoverFixture({ maxDepth: 50, maxSeconds: 0 });
  assert.match(timed.budget!.exhausted ?? "", /time budget \(0 s\)/);
});

// ---------- flake rates, versioned score ----------
const chk = (test_name: string, status: ExecutedCheck["status"]): ExecutedCheck => ({ test_name, category: "functionality", tool: "t", status });
const runRec = (n: number, commit: string, checks: ExecutedCheck[]): RunRecord => ({ run_id: `r${n}`, project: "p", target: "t", commit, started: `2026-01-0${n}T00:00:00Z`, finished: `2026-01-0${n}T00:01:00Z`, environment: "", executed: checks, findings: [] });

test("flake rates: a retry that passes, or a change at the same commit, counts; a change between commits does not", () => {
  const runs = [
    runRec(1, "aaa", [chk("login", "passed"), chk("cart", "passed"), chk("search", "passed")]),
    runRec(2, "aaa", [chk("login", "failed"), chk("cart", "flaky"), chk("search", "passed")]),
    runRec(3, "bbb", [chk("login", "passed"), chk("cart", "passed"), chk("search", "failed")]),
    runRec(4, "bbb", [chk("login", "passed"), chk("cart", "passed"), chk("search", "failed"), chk("new", "skipped")]),
  ];
  const fr = Object.fromEntries(flakeRates(runs).map((x) => [x.test_name, x]));
  assert.equal(fr.login.flips, 1, "passed -> failed at commit aaa");
  assert.equal(fr.login.rate, 0.25);
  assert.equal(fr.cart.flaky, 1); assert.equal(fr.cart.flips, 0, "a flaky run is not also a flip");
  assert.equal(fr.search.rate, 0, "failing after a new commit is a regression, not a flake");
  assert.equal(fr.new, undefined, "skipped checks are not executions");
  assert.deepEqual(flakeRates(runs, 2).find((x) => x.test_name === "login")!.runs, ["r3", "r4"], "only the window counts");
});

const finding = (fp: string, severity: Finding["severity"]): Finding => ({ fingerprint: fp, severity, classification: "Confirmed", kind: "product_defect", category: "functionality", test_name: fp, summary: fp } as Finding);
test("score: versioned, with every input recorded; the same inputs give the same hash", () => {
  const checks = [chk("a", "passed"), chk("b", "failed")];
  const s1 = computeScore(checks, [finding("f2", "high"), finding("f1", "low")], 0), s2 = computeScore(checks, [finding("f1", "low"), finding("f2", "high")], 0);
  assert.equal(s1.version, SCORE_VERSION);
  assert.equal(s1.inputsHash, s2.inputsHash, "finding order does not matter");
  assert.deepEqual(s1.inputs.defects.map((d) => [d.fingerprint, d.penalty]), [["f1", 4], ["f2", 20]]);
  assert.deepEqual(s1.inputs.checks.functionality, { ran: 2, failed: 1 });
  assert.notEqual(computeScore(checks, [finding("f1", "low")], 0).inputsHash, s1.inputsHash);
  assert.notEqual(computeScore(checks, [finding("f1", "low"), finding("f2", "high")], 1).inputsHash, s1.inputsHash, "environment failures are an input");
});

// ---------- the pipeline report ----------
test("report: timeline, visual grid, flake rates, defect history and score inputs", async () => {
  const { renderHtml } = await import("@qa/pipeline/report.ts");
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-p7-report-"));
  try {
    const png = new PNG({ width: 200, height: 120 }); png.data.fill(200);
    fs.mkdirSync(path.join(runDir, "evidence", "visual", "current"), { recursive: true }); fs.writeFileSync(path.join(runDir, "evidence", "visual", "current", "x.png"), PNG.sync.write(png));
    const cell = (browser: "chromium" | "firefox", status: "same" | "changed") => ({ route: "/", browser, viewport: "desktop" as const, status, diffRatio: status === "changed" ? 0.031 : 0, current: "evidence/visual/current/x.png", consoleErrors: [], failedRequests: [] });
    const score = computeScore([chk("a", "passed")], [finding("f1", "low")], 0);
    const timeline: TimelineEvent[] = [{ at: "2026-01-01T00:00:00.000Z", kind: "phase", label: "run started" }, { at: "2026-01-01T00:00:02.000Z", kind: "step", label: "s1 playwright_browser: 3 checks, 0 findings", status: "pass", ms: 4000 }];
    const html = renderHtml({
      run_id: "run-x", project: "p", target: "http://x", commit: "c", environment: "", isolation: "docker", started: "", finished: "", scopeText: "",
      plan: { planner: "deterministic", notes: [], steps: [], stack: { languages: [], frameworks: [], confidence: 0 }, unsupported: [] } as never,
      executed: [], findings: [], score, summary: { notes: {}, executive_summary: "", dropped: [], llm: false } as never, history: {}, videos: [], testCases: [], network: {}, captures: [], observations: [],
      comparison: { newFps: [], persistentFps: [], resolved: [], regressed: [] }, limitations: [], runCount: 4,
      defects: [{ fingerprint: "abcdef1234567890", test_name: "t", summary: "Cart total wrong", status: "regressed", first_seen_run: "r1", first_seen_commit: "aaa", last_seen_run: "run-x", occurrences: 3 }],
      flakes: [{ test_name: "login", executions: 4, flaky: 0, flips: 1, rate: 0.25, last: "passed", runs: [] }], timeline,
      visual: { os: "linux", versions: ["chromium 1", "firefox 2"], cells: [cell("chromium", "same"), cell("firefox", "changed")] },
    }, runDir);
    assert.match(html, /Run timeline/); assert.match(html, /s1 playwright_browser/); assert.match(html, /4\.0 s/);
    assert.match(html, /Cross-browser visual grid/); assert.match(html, /changed 3\.10 %/); assert.match(html, /src="data:image\/png;base64,/, "grid thumbnails are embedded");
    assert.match(html, /Flake rates/); assert.match(html, /<b>25 %<\/b>/);
    assert.match(html, /Defect history/); assert.match(html, /<b>regressed<\/b>/); assert.match(html, /abcdef123456/);
    assert.match(html, new RegExp(`formula <code>${SCORE_VERSION}</code>`)); assert.match(html, new RegExp(score.inputsHash.slice(0, 16)));
  } finally { fs.rmSync(runDir, { recursive: true, force: true }); }
});

// ---------- with the database: the vault by name, the run timeline ----------
const BASE_DB = process.env.TEST_DATABASE_URL;
const skip = BASE_DB ? false : "TEST_DATABASE_URL not set";
let mods: { db: typeof import("@qa/data/db.ts"); vault: typeof import("@qa/data/vault.ts"); store: typeof import("@qa/data/runstore.ts"); runs: typeof import("@qa/data/runs.ts"); jobs: typeof import("@qa/worker/jobs.ts") };
const user = { id: "usr_p7", email: "o@example.com", name: "Owner", workspaceId: "ws_p7", role: "owner" as const, mustChangePassword: false, sso: false };
before(async () => {
  if (!BASE_DB) return;
  const u = new URL(BASE_DB), name = `${u.pathname.slice(1)}_phase7`;
  const admin = new pg.Client({ connectionString: BASE_DB }); await admin.connect();
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  u.pathname = `/${name}`;
  Object.assign(process.env, { DATABASE_URL: u.toString(), QA_VAULT_KEY: crypto.randomBytes(32).toString("hex"), QA_GRID: "0", QA_WEB_WORKER: "0" });
  delete process.env.REDIS_URL;
  mods = { db: await import("@qa/data/db.ts"), vault: await import("@qa/data/vault.ts"), store: await import("@qa/data/runstore.ts"), runs: await import("@qa/data/runs.ts"), jobs: await import("@qa/worker/jobs.ts") };
  await resetAppSchema(mods.db.db());
  await mods.db.migrate();
  const q = (sql: string, p: unknown[] = []) => mods.db.db().query(sql, p);
  await q("INSERT INTO app_users(id,email,name) VALUES ($1,$2,'Owner')", [user.id, user.email]);
  await q("INSERT INTO app_workspaces(id,name) VALUES ($1,'Phase 7')", [user.workspaceId]);
  await q("INSERT INTO app_memberships(user_id,workspace_id,role) VALUES ($1,$2,'owner')", [user.id, user.workspaceId]);
});
after(async () => { await mods?.jobs.stopJobs(); await mods?.db.closeDb(); });

test("vault: secrets by name for discovery; a missing name is an error; the reveal is audited without values", { skip }, async () => {
  await mods.vault.putSecret(user, "shop-email", "username", EMAIL);
  await mods.vault.putSecret(user, "shop-password", "password", PASSWORD);
  const v = await mods.vault.revealByName(user.workspaceId, ["shop-email", "shop-password"], "test");
  assert.deepEqual(v, { "shop-email": EMAIL, "shop-password": PASSWORD });
  await assert.rejects(mods.vault.revealByName(user.workspaceId, ["shop-email", "shop-pasword"]), /not in the vault.*shop-pasword/);
  await assert.rejects(mods.vault.revealByName("ws_other", ["shop-email"]), /not in the vault/, "other workspaces' secrets are not visible");
  const a = (await mods.db.db().query("SELECT detail FROM app_audit WHERE action='vault.reveal'")).rows;
  assert.equal(a.length, 1);
  assert.deepEqual(a[0].detail.names, ["shop-email", "shop-password"]);
  assert.ok(!JSON.stringify(a).includes(PASSWORD));
});

test("run timeline from app_run_events and app_run_steps: states with durations, attempts, notes, steps in time order", { skip }, async () => {
  const sid = `ts_${crypto.randomBytes(6).toString("hex")}`;
  await mods.db.db().query("INSERT INTO app_test_sessions(id, workspace_id, created_by, target_url, state, intake) VALUES ($1,$2,$3,'https://shop.example.com/','ready','{}')", [sid, user.workspaceId, user.id]);
  const run = await mods.runs.enqueueRun(sid, { createdBy: user.id });
  await mods.store.transition(run.id, "running", { attempt: 1, started: true });
  await mods.store.noteRun(run.id, "waiting", { reason: "project busy" });
  await new Promise((r) => setTimeout(r, 30));
  const t = Date.now();
  await mods.store.saveSteps(run.id, 1, [{ text: "Opened the home page", status: "pass", at: new Date(t).toISOString() }, { text: "Cart total is wrong", status: "fail", at: new Date(t + 5).toISOString() }]);
  await new Promise((r) => setTimeout(r, 30));
  await mods.store.transition(run.id, "passed", { outcome: "defect_detected", finished: true });
  const tl = await mods.store.runTimeline(run.id);
  assert.deepEqual(tl.filter((e) => e.kind === "state").map((e) => e.label.split(" (")[0]), ["new → queued", "queued → running", "running → passed"]);
  const running = tl.find((e) => e.label.startsWith("queued → running"))!;
  assert.match(running.label, /attempt 1/);
  assert.ok((running.ms ?? 0) >= 50, `the running state lasted until the next state change (${running.ms} ms)`);
  assert.equal(tl.find((e) => e.label.startsWith("running → passed"))!.status, "pass");
  assert.ok(tl.some((e) => e.kind === "note" && /waiting: project busy/.test(e.label)));
  assert.deepEqual(tl.filter((e) => e.kind === "step").map((e) => [e.label, e.status]), [["Opened the home page", "pass"], ["Cart total is wrong", "fail"]]);
  assert.deepEqual(tl.map((e) => e.at), [...tl.map((e) => e.at)].sort(), "in time order");
  const html = timelineHtml(tl);
  assert.match(html, /Run timeline/); assert.match(html, /Cart total is wrong/);
  const { reportPdfHtml } = await import("@qa/reports/report-html.ts");
  assert.match(reportPdfHtml([], { title: "QA Test Report", target: "https://shop.example.com/", runId: sid }, { timeline: tl }), /Run timeline/, "the run PDF has the timeline");
});

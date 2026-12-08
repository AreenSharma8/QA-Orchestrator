import fs from "node:fs";
import path from "node:path";
import type { QaConfig, Scope } from "@qa/core/types.ts";
import { runPipeline } from "@qa/pipeline/pipeline.ts";
import { openStore } from "@qa/pipeline/store.ts";
import { dockerAvailable, type Isolation } from "@qa/runner/executor.ts";
import { loadTestData } from "@qa/core/testdata.ts";
import { discover } from "@qa/runner/discovery/discover.ts";
import { generateCatalog } from "@qa/core/catalog/generate.ts";
import { approve, diffCatalogs, formatDiff, loadApproved, loadCatalogFile, loadClarifications, loadLatestInventory, loadPointer, loadProposed, loadProposedDiff, propose, saveInventory } from "@qa/pipeline/catalog/store.ts";
import { catalogToConfig } from "@qa/core/catalog/outcomes.ts";
import type { Catalog } from "@qa/core/catalog/types.ts";
import type { Step } from "@qa/core/types.ts";
import { spawnSync } from "node:child_process";
import { impactOf, nothingToTest, scopeConfig } from "@qa/core/impact.ts";
import type { PrScope } from "@qa/pipeline/pipeline.ts";

/** Files changed between two refs, relative to the app's folder (files outside it are not part of this site). */
function gitChanged(repoDir: string, base: string, head: string): string[] {
  const r = spawnSync("git", ["diff", "--name-only", "--relative", `${base}...${head}`], { cwd: repoDir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git diff ${base}...${head} failed in ${repoDir}: ${(r.stderr || "").trim().split("\n")[0]} (or pass --changed a,b,c)`);
  return r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}
function gitRev(repoDir: string, ref: string): string | undefined {
  const r = spawnSync("git", ["rev-parse", ref], { cwd: repoDir, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

function flags(argv: string[]) {
  const f: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith("--")) { const k = argv[i].slice(2); const n = argv[i + 1]; if (n && !n.startsWith("--")) { f[k] = n; i++; } else f[k] = true; }
  return f;
}

// Load ./.env (git-ignored) if present; real environment variables take precedence.
try { if (fs.existsSync(".env")) process.loadEnvFile(".env"); } catch (e) { console.error("warning: could not read .env:", (e as Error).message); }

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const f = flags(rest);
  if (cmd === "run" || cmd === "pr") {
    const configPath = path.resolve(String(f.config ?? "qa.config.json"));
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8")) as QaConfig;
    const repoDir = path.resolve(String(f.repo ?? path.dirname(configPath)));
    // Test data (accounts, address, payment test values) -> QA_SECRET_* env vars. Default: testdata.local.json next to the config.
    const tdFile = path.resolve(String(f.testdata ?? path.join(path.dirname(configPath), "testdata.local.json")));
    const loaded = loadTestData(tdFile);
    if (loaded.length) console.log(`test data: loaded ${loaded.length} value(s) from ${path.relative(process.cwd(), tdFile)} (values not shown)`);
    const host = new URL(cfg.baseUrl).hostname;
    if (f.watch) process.env.QA_HEADED = "1"; // --watch: visible, slowed browser window (forces local mode)
    const isolation = (f.watch ? "local" : String(f.isolation ?? "local")) as Isolation;
    if (isolation === "docker" && !dockerAvailable()) throw new Error("--isolation docker requested but Docker is not available");
    const extra = String(f["allow-hosts"] ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean); // hosts the page may load from (API/CDN); browser sub-requests only
    const scope: Scope = { allowedHosts: [host, ...extra], allowPrivate: !!f["allow-private"], authorizedBy: String(f["authorized-by"] ?? "") };
    const store = await openStore(path.resolve(String(f.data ?? "data")));
    const fixed = !!f.fixed;
    // --catalog: run the approved (or an explicitly named) test-case catalog instead of the hand-written config
    let catalog: { cat: Catalog; approved: boolean; caseMode: "all" | "public"; file: string; pending?: { against: string; text: string } } | undefined;
    let runCfg = cfg;
    if (f.catalog) {
      const siteDir = path.dirname(configPath);
      const approvedCat = loadApproved(siteDir);
      const file = f["catalog-file"] ? path.resolve(String(f["catalog-file"])) : path.join(siteDir, "catalog", `catalog.v${loadPointer(siteDir)?.version}.json`);
      const cat = f["catalog-file"] ? loadCatalogFile(file) : approvedCat;
      if (!cat) throw new Error(`no approved catalog in ${siteDir}/catalog (run: discover, catalog generate, catalog approve), or pass --catalog-file`);
      const caseMode = String(f.cases ?? "all") as "all" | "public";
      if (!["all", "public"].includes(caseMode)) throw new Error("--cases must be all or public");
      runCfg = catalogToConfig(cat, cfg, caseMode);
      const need = new Set<string>(); const walk = (l: Step[]) => l.forEach((x) => { if (x.action === "fillEnv") need.add(x.env); if (x.action === "ifUrlContains") walk(x.then); });
      runCfg.workflows.forEach((w) => walk(w.steps));
      const missing = [...need].filter((k) => process.env[k] === undefined);
      if (missing.length) throw new Error(`--cases all needs test data for: ${missing.join(", ")} (add them to testdata.local.json, or run --cases public)`);
      for (const h of cat.config.allowHosts) if (!scope.allowedHosts.includes(h)) scope.allowedHosts.push(h);
      const pend = loadProposedDiff(siteDir);
      catalog = { cat, approved: !!approvedCat && approvedCat.catalogHash === cat.catalogHash, caseMode, file: path.relative(process.cwd(), file), pending: pend && pend.proposedHash !== cat.catalogHash ? { against: pend.against, text: pend.text } : undefined };
      console.log(`catalog: v${cat.version} ${catalog.approved ? "(approved)" : "(NOT approved: verification run)"} ${cat.cases.length} cases, mode ${caseMode}, hash ${cat.catalogHash.slice(0, 12)}`);
    }
    // qa pr: only what the pull request's changed files can affect, against its preview deployment.
    let pr: PrScope | undefined;
    if (cmd === "pr") {
      const base = String(f.base ?? "origin/main"), head = String(f.head ?? "HEAD");
      const changed = f.changed ? String(f.changed).split(",").map((x) => x.trim()).filter(Boolean) : gitChanged(repoDir, base, head);
      const impact = impactOf(changed, runCfg);
      const previewUrl = f["preview-url"] ? String(f["preview-url"]) : undefined;
      runCfg = { ...scopeConfig(runCfg, impact), ...(previewUrl ? { baseUrl: previewUrl } : {}) };
      if (previewUrl) { const h = new URL(previewUrl).hostname; if (!scope.allowedHosts.includes(h)) scope.allowedHosts.push(h); }
      console.log(`pull request ${base}...${head}: ${changed.length} changed file(s)`);
      for (const x of impact.files) console.log(`  ${x.effect === "full" ? "ALL " : x.effect === "targets" ? "RUN " : "skip"}  ${x.file}  (${x.why})`);
      console.log(impact.full ? "-> everything runs" : `-> ${impact.routes.length} route(s) [${impact.routes.join(", ")}], ${impact.workflows.length} workflow(s), ${impact.api.length} API check(s)`);
      if (nothingToTest(runCfg)) { console.log("nothing on the site can be affected by these changes: no run needed"); await store.close(); return; }
      pr = { base, head, previewUrl, impact };
      if (!f.revision) f.revision = gitRev(repoDir, head) ?? head;
    }
    const out = await runPipeline({ project: String(f.project ?? cfg.name), config: runCfg, repoDir, scope, isolation, store, outDir: path.resolve(String(f.out ?? "runs")), testCasesFile: catalog || pr ? undefined : path.join(path.dirname(configPath), "testcases.json"), revision: f.revision ? String(f.revision) : fixed ? "demo-fixed" : undefined, zap: !!f.zap, startApp: f.start ? { env: fixed ? { FIXED: "1" } : {} } : undefined, catalog, pr, onProgress: (m) => console.log(m) });
    await store.close();
    const s = out.score;
    console.log(`\nrun ${out.run_id} @ ${out.commit}\nscore: ${s.overall ?? "n/a"}${s.provisional ? " (provisional)" : ""} confidence=${s.confidence.level}`);
    for (const c of s.categories) console.log(`  ${c.label}: ${c.assessed ? c.score : "Not assessed"}`);
    if (out.catalogRun) { const d = out.catalogRun.score; console.log(`deterministic QA score: ${d.overall ?? "n/a"}${d.provisional ? " (provisional)" : ""}  coverage ${d.coverage.pct}%  inputs ${d.inputsHash.slice(0, 12)}  env ${out.catalogRun.env.hash}\n  ${Object.entries(d.counts).map(([k, n]) => `${k} ${n}`).join(", ")}${out.catalogRun.flaky.length ? `\n  flaky: ${out.catalogRun.flaky.join(", ")}` : ""}`); }
    console.log(`findings: ${out.findings.length}\nreport: ${out.reportHtml}${out.reportPdf ? "\npdf: " + out.reportPdf : ""}`);
  } else if (cmd === "discover") {
    const configPath = path.resolve(String(f.config ?? "qa.config.json"));
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8")) as QaConfig;
    const siteDir = path.dirname(configPath);
    const tdFile = path.resolve(String(f.testdata ?? path.join(siteDir, "testdata.local.json")));
    const loaded = loadTestData(tdFile);
    if (loaded.length) console.log(`test data: loaded ${loaded.length} value(s) (values not shown)`);
    if (!String(f["authorized-by"] ?? "").trim()) throw new Error("--authorized-by is required: state who authorized testing this site");
    const host = new URL(cfg.baseUrl).hostname;
    const extra = String(f["allow-hosts"] ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
    const scope: Scope = { allowedHosts: [host, ...extra], allowPrivate: !!f["allow-private"], authorizedBy: String(f["authorized-by"]) };
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const outDir = path.resolve(String(f.out ?? "runs"), `discovery-${stamp}`);
    let app: import("node:child_process").ChildProcess | undefined;
    if (f.start) { const { spawn } = await import("node:child_process"); app = spawn(cfg.startCommand!, { cwd: path.resolve(String(f.repo ?? siteDir)), shell: true, env: { ...process.env, PORT: new URL(cfg.baseUrl).port || "80" }, stdio: "ignore", windowsHide: true }); await new Promise((r) => setTimeout(r, 2500)); }
    // Login through the vault: --vault-email / --vault-password name secrets of --workspace (DATABASE_URL and QA_VAULT_KEY needed).
    let credentials: { email: string; password: string; source: string } | undefined;
    if (f["vault-email"] || f["vault-password"]) {
      if (!f["vault-email"] || !f["vault-password"] || !f.workspace) throw new Error("--vault-email, --vault-password and --workspace go together");
      if (!process.env.DATABASE_URL) throw new Error("the vault needs DATABASE_URL");
      const { revealByName } = await import("@qa/data/vault.ts"), { closeDb } = await import("@qa/data/db.ts");
      const names = [String(f["vault-email"]), String(f["vault-password"])];
      try { const v = await revealByName(String(f.workspace), names, "cli discover"); credentials = { email: v[names[0]], password: v[names[1]], source: `vault (${names.join(", ")})` }; }
      finally { await closeDb(); }
      console.log(`login: from the vault (${names.join(", ")}; values not shown)`);
    }
    try {
      const cl = loadClarifications(siteDir);
      if (cl.extraSeeds?.length || cl.ignorePaths?.length) console.log(`clarifications: +${cl.extraSeeds?.length ?? 0} page(s), ignoring ${cl.ignorePaths?.length ?? 0}`);
      const inv = await discover({ ignore: cl.ignorePaths, site: String(f.project ?? cfg.name), baseUrl: cfg.baseUrl, seeds: [...cfg.routes, ...(cl.extraSeeds ?? [])], scope, outDir, maxPages: Number(f["max-pages"] ?? 50), maxDepth: Number(f["max-depth"] ?? 4), maxSeconds: Number(f["max-seconds"] ?? 600), maxActions: Number(f["max-actions"] ?? 1000), credentials, account: f.account ? String(f.account) : undefined, explore: !f["no-explore"], headed: !!f.watch, allowHosts: extra, log: (m) => console.log(m) });
      const file = saveInventory(siteDir, inv);
      const by = (st: string) => inv.pages.filter((p) => p.state === st);
      console.log(`\ninventory: ${path.relative(process.cwd(), file)}  (evidence: ${path.relative(process.cwd(), outDir)})`);
      for (const st of ["logged-out", "logged-in"]) if (by(st).length) { console.log(`  ${st}: ${by(st).length} page(s)`); for (const p of by(st)) console.log(`    ${p.path.padEnd(28)} ${String(p.status).padEnd(4)} ${p.purpose}${p.forms.length ? `  forms: ${p.forms.map((x) => x.kind).join(",")}` : ""}${p.dynamic.detected ? "  [dynamic]" : ""}`); }
      if (inv.shop) console.log(`  shop: product ${inv.shop.productPath ?? "-"}, variants ${inv.shop.variants?.options.map((o) => o.text).join("/") ?? "-"}, cart ${inv.shop.cartPath ?? "-"}, checkout ${inv.shop.checkoutPath ?? "-"}, payment ${(inv.shop.paymentOptions ?? []).map((p) => p.text).join(", ") || "-"}`);
      console.log(`  structure hash: ${inv.structureHash.slice(0, 16)}`);
      if (inv.budget) console.log(`  budget: ${inv.budget.used.pages} page(s), ${inv.budget.used.actions}/${inv.budget.limits.maxActions} actions, ${inv.budget.used.seconds}/${inv.budget.limits.maxSeconds} s${inv.budget.exhausted ? `  STOPPED: the ${inv.budget.exhausted} ran out` : ""}${inv.budget.skippedSameState ? `; ${inv.budget.skippedSameState} page(s) had the same state as an earlier one (links not explored again)` : ""}`);
      if (inv.flows?.length) console.log(`  flows: ${inv.flows.length} page-to-page step(s); review them with: qa catalog review --site ${path.relative(process.cwd(), siteDir) || "."}`);
      const ap = loadApproved(siteDir);
      if (ap) console.log(ap.inventoryHash === inv.structureHash ? `  no structural change since approved catalog v${ap.version}: run \`catalog generate\`; if the generated catalog is identical, v${ap.version} is reused` : `  STRUCTURE CHANGED since approved catalog v${ap.version}: run \`catalog generate\` to see the proposed test-case changes`);
      if (inv.states.length) { console.log("  states seen:"); for (const s of inv.states) console.log(`    ${s.state.padEnd(16)} ${s.page}  ${s.note.slice(0, 90)}`); }
      if (inv.questions.length) { console.log("\nquestions for you:"); inv.questions.forEach((q, i) => console.log(`  ${i + 1}. ${q}`)); console.log(`answer them in ${path.relative(process.cwd(), path.join(siteDir, "catalog", "clarifications.json"))} ({ \"extraSeeds\": [\"/page\"], \"ignorePaths\": [\"/page\"] }) or with --account, then run discover again`); }
    } finally { if (app?.pid) { const { spawnSync } = await import("node:child_process"); if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(app.pid), "/T", "/F"]); else app.kill("SIGKILL"); } }
  } else if (cmd === "catalog") {
    const sub = rest[0];
    const siteDir = path.resolve(String(f.site ?? "."));
    if (sub === "generate") {
      const inv = loadLatestInventory(siteDir); if (!inv) throw new Error(`no inventory in ${siteDir}/catalog (run discover first)`);
      const stamp = inv.discoveredAt.replace(/[-:T.Z]/g, "").slice(0, 14);
      const cat = generateCatalog(inv, { prev: loadApproved(siteDir), version: (loadPointer(siteDir)?.version ?? 0) + 1, createdAt: new Date().toISOString(), inventoryFile: `inventory-${stamp}.json`, account: f.account ? String(f.account) : undefined, includeTestPayment: !!f["include-test-payment"], allowPlaceOrder: !!f["allow-place-order"] });
      const r = propose(siteDir, cat);
      const modes = (m: string) => cat.cases.filter((c) => c.mode === m).length;
      if (r.status === "unchanged") console.log(`catalog unchanged (hash ${cat.catalogHash.slice(0, 12)}): approved v${loadPointer(siteDir)!.version} is reused; nothing to approve`);
      else { console.log(`proposed catalog: ${cat.cases.length} cases (${modes("public")} public, ${modes("credentialed")} credentialed), hash ${cat.catalogHash.slice(0, 12)}\n  file: ${path.relative(process.cwd(), path.join(siteDir, "catalog", "catalog.proposed.json"))}`); if (r.diff) console.log(`changes vs approved:\n${formatDiff(r.diff)}`); console.log(`approve with: qa catalog approve --site ${path.relative(process.cwd(), siteDir)} --approved-by "<name>"`); }
    } else if (sub === "diff") {
      const a = loadApproved(siteDir), p = loadProposed(siteDir);
      if (!p) console.log("no proposed catalog"); else if (!a) console.log(`no approved catalog yet; the proposal has ${p.cases.length} cases`); else console.log(formatDiff(diffCatalogs(a, p)));
    } else if (sub === "approve") {
      if (!String(f["approved-by"] ?? "").trim()) throw new Error("--approved-by is required");
      const c = approve(siteDir, String(f["approved-by"]));
      if (process.env.DATABASE_URL) { const st = await openStore(path.resolve("data")); await st.saveCatalog?.(c.site, c, c); await st.close(); }
      console.log(`approved catalog v${c.version} (${c.cases.length} cases, hash ${c.catalogHash.slice(0, 12)})`);
    } else if (sub === "review") {
      // One page to review before approving: how to reach each discovered page (the flow catalog) and every proposed case.
      const { flowCatalog, reviewHtml } = await import("@qa/core/catalog/flows.ts");
      const inv = loadLatestInventory(siteDir); if (!inv) throw new Error(`no inventory in ${siteDir}/catalog (run discover first)`);
      const cat = loadProposed(siteDir) ?? loadApproved(siteDir);
      const out = path.join(siteDir, "catalog", "review.html");
      fs.writeFileSync(out, reviewHtml(inv, cat ?? undefined, loadProposedDiff(siteDir) ?? undefined));
      const fc = flowCatalog(inv);
      console.log(`review page: ${path.relative(process.cwd(), out)}`);
      console.log(`  ${fc.journeys.length} page(s) reachable from ${fc.entry}, ${fc.unreachable.length} not reachable by clicking${cat ? `; ${cat.cases.length} ${cat.status} case(s)` : ""}`);
    } else if (sub === "show") {
      const a = loadApproved(siteDir), p = loadProposed(siteDir);
      for (const [label, c] of [["approved", a], ["proposed", p]] as const) if (c) { console.log(`${label}: v${c.version} ${c.cases.length} cases, hash ${c.catalogHash.slice(0, 12)}, inventory ${c.inventoryHash.slice(0, 12)}`); for (const x of c.cases) console.log(`  ${x.id.padEnd(30)} ${x.mode.padEnd(12)} ${x.severity.padEnd(8)} ${x.feature}`); }
      if (!a && !p) console.log("no catalog yet");
    } else throw new Error("usage: qa catalog generate|diff|review|approve|show --site <targets/site>");
  } else if (cmd === "visual" && rest[0] === "approve") {
    // Copies a run's visual captures into the repository's baselines (all of them, or one browser / width / route).
    const { slug } = await import("@qa/runner/runners/common.ts");
    const repo = path.resolve(String(f.repo ?? ".")), run = path.resolve(String(f.run ?? ""));
    const src = path.join(run, "evidence", "visual", "current");
    if (!fs.existsSync(src)) throw new Error(`no visual captures in ${run} (expected evidence/visual/current)`);
    const only = (p: string) => (!f.browser || p.split(path.sep)[0].startsWith(`${f.browser}-`)) && (!f.viewport || p.split(path.sep)[1] === f.viewport) && (!f.route || p.split(path.sep)[2] === `${slug(String(f.route))}.png`);
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    const files = walk(src).map((x) => path.relative(src, x)).filter(only);
    for (const r of files) { const to = path.join(repo, "visual-baselines", r); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(src, r), to); }
    console.log(`approved ${files.length} baseline(s) into ${path.join(repo, "visual-baselines")}${f["approved-by"] ? ` (by ${f["approved-by"]})` : ""}`);
  } else if (cmd === "enumerate") {
    // Explore step 1, on its own: every interactable on one page, with stable ids (no AI). Same scope rules as a run.
    const url = rest.find((x) => !x.startsWith("--") && /^https?:\/\//.test(x)) ?? String(f.url ?? "");
    if (!url) throw new Error("usage: qa enumerate <url> --authorized-by <text> [--allow-private] [--out file.json] [--no-expand]");
    if (!String(f["authorized-by"] ?? "").trim()) throw new Error("--authorized-by is required: state who authorized testing this site");
    const { assertInScope } = await import("@qa/core/scope.ts");
    const scope: Scope = { allowedHosts: [new URL(url).hostname], allowPrivate: !!f["allow-private"], authorizedBy: String(f["authorized-by"]) };
    assertInScope(url, scope);
    const { chromium } = await import("playwright");
    const { observePage } = await import("@qa/runner/explore/observe.ts");
    const { enumerate } = await import("@qa/runner/explore/enumerate.ts");
    const { gotoResilient } = await import("@qa/runner/resilient.ts");
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 850 } });
      await ctx.route("**/*", (r) => { try { assertInScope(r.request().url(), scope); return r.continue(); } catch { return r.abort("blockedbyclient"); } });
      const page = await ctx.newPage();
      const g = await gotoResilient(page, url);
      if (g.error) throw new Error(`the page did not open: ${g.error}`);
      const o = await observePage(page);
      for (const d of o.dismissed) console.log(`dismissed ${d.kind} "${d.label}" (${d.how})`);
      const e = await enumerate(page, { expand: !f["no-expand"] });
      console.log(`${e.elements.length} interactable(s) on ${e.url} in ${e.ms} ms (${e.frames} frame(s), ${e.expanded.length} menu(s)/panel(s) opened)`);
      for (const x of e.elements) console.log(`  ${x.id}  ${x.role.padEnd(10)} ${JSON.stringify(x.name.slice(0, 40)).padEnd(44)} ${x.href ? new URL(x.href).pathname : ""}${x.frame ? "  [in a frame]" : ""}${x.revealedBy ? `  [revealed by ${x.revealedBy.how}]` : ""}`);
      for (const n of e.notes) console.log(`note: ${n}`);
      if (f.out) { fs.writeFileSync(String(f.out), JSON.stringify(e, null, 2)); console.log(`written: ${f.out}`); }
    } finally { await browser.close(); }
  } else if (cmd === "explore") {
    // The explore engine: act on every interactable once, build the state graph, label, fill, check, find what is
    // absent, and learn from verified outcomes (knowledge store). Same scope rules as a run.
    // --replay <run folder>: the same actions as that run, in order, with its seed and playbooks.
    const replayOf = f.replay ? JSON.parse(fs.readFileSync(path.join(String(f.replay), "graph.json"), "utf8")) as import("@qa/runner/explore/graph.ts").ExploreGraph : undefined;
    const url = rest.find((x) => !x.startsWith("--") && /^https?:\/\//.test(x)) ?? (f.url ? String(f.url) : replayOf?.startUrl ?? "");
    if (!url) throw new Error("usage: qa explore <url> --authorized-by <text> [--allow-private] [--out dir] [--max-steps 200] [--max-depth 6] [--max-minutes 15] [--playbook auth,ecommerce] [--seed n] [--locale en_IN] [--no-fill] [--no-ai] [--no-learn] [--workspace id] [--orders off|cod|test|auto] [--no-logout] [--max-ai-usd n] [--replay <run folder>] [--sign-in signup|account --login-email e --login-password-env VAR] [--survey] [--workers 4] [--max-pages 40] [--plan <file.csv|json|yaml|md|txt>]");
    const orders = String(f.orders ?? "off");
    // --sign-in signup: the run makes its own test account and logs in with it; --sign-in account: a test account,
    // --login-email <email> --login-password-env <VAR> (the password is read from that environment variable, never typed here).
    const signInMode = f["sign-in"] ? String(f["sign-in"]) : undefined;
    if (signInMode && !["signup", "account"].includes(signInMode)) throw new Error("--sign-in is signup or account");
    let signIn: { mode: "signup" } | { mode: "account"; email: string; password: string } | undefined = signInMode === "signup" ? { mode: "signup" } : undefined;
    if (signInMode === "account") {
      const email = String(f["login-email"] ?? ""), envName = String(f["login-password-env"] ?? ""), password = envName ? process.env[envName] : undefined;
      if (!email || !envName) throw new Error("--sign-in account needs --login-email <email> and --login-password-env <VARIABLE holding the password>");
      if (!password) throw new Error(`the environment variable ${envName} is not set (it should hold the test account's password)`);
      signIn = { mode: "account", email, password };
    }
    if (!["off", "cod", "test", "auto"].includes(orders)) throw new Error("--orders is one of off, cod, test, auto");
    if (!String(f["authorized-by"] ?? "").trim()) throw new Error("--authorized-by is required: state who authorized testing this site");
    const { assertInScope } = await import("@qa/core/scope.ts");
    // With test-mode payments, the gateways' own hosts load their card fields: they join the scope for this run only.
    const GATEWAYS = ["*.stripe.com", "*.stripe.network", "*.stripecdn.com", "*.razorpay.com"];
    const scope: Scope = { allowedHosts: [new URL(url).hostname, ...(orders === "test" || orders === "auto" ? GATEWAYS : [])], allowPrivate: !!f["allow-private"], authorizedBy: String(f["authorized-by"]) };
    assertInScope(url, scope);
    const { chromium } = await import("playwright");
    const { exploreGraph } = await import("@qa/runner/explore/crawl.ts");
    const R = await import("@qa/runner/explore/report.ts");
    const { coverage, toMarkdown } = await import("@qa/runner/explore/graph.ts");
    const outDir = path.resolve(String(f.out ?? path.join("runs", `explore-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}`)));
    fs.mkdirSync(outDir, { recursive: true });
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 850 }, acceptDownloads: false });
      await ctx.route("**/*", (r) => { try { assertInScope(r.request().url(), scope); return r.continue(); } catch { return r.abort("blockedbyclient"); } });
      const page = await ctx.newPage();
      const num = (k: string) => (f[k] !== undefined ? Number(f[k]) : undefined);
      const { TestData } = await import("@qa/runner/explore/data.ts");
      const playbooks = f.playbook ? String(f.playbook).split(",").map((x) => x.trim()).filter(Boolean) : replayOf?.playbooks?.names.length ? replayOf.playbooks.names : undefined;
      const data = f["no-fill"] ? (false as const) : new TestData({ seed: num("seed") ?? replayOf?.data?.seed, locale: f.locale ? String(f.locale) : replayOf?.data?.locale });
      // Knowledge: what earlier runs verified and people set for this site (unless --no-learn).
      const K = f["no-learn"] ? undefined : await import("@qa/data/knowledge.ts").then((m) => m.openKnowledge());
      const L = await import("@qa/runner/explore/learn.ts");
      const workspaceId = f.workspace ? String(f.workspace) : "";
      let classifier: import("@qa/runner/explore/classify.ts").Classifier | undefined;
      if (K) {
        const c = await L.classifierFor(K, workspaceId, L.siteOf(url), { model: f["no-ai"] ? false : undefined });
        classifier = c.classifier;
        console.log(`knowledge: ${K.where}; ${c.known} label(s) for ${L.siteOf(url)} (${c.human} set by people, ${c.verified} verified)`);
      } else if (f["no-ai"]) classifier = new (await import("@qa/runner/explore/classify.ts")).Classifier({ model: false });
      const startedAt = new Date();
      // Ctrl+C: the run stops at the next step and still writes its reports (a second Ctrl+C quits at once).
      let stopRequested = false;
      process.on("SIGINT", () => { if (stopRequested) process.exit(130); stopRequested = true; console.log("\nstopping: finishing the current step, then writing the reports (Ctrl+C again to quit now)"); });
      const partial = (pg: import("@qa/runner/explore/graph.ts").ExploreGraph) => { const rp = R.buildReport(pg); fs.writeFileSync(path.join(outDir, "report.partial.json"), JSON.stringify(rp, null, 2)); fs.writeFileSync(path.join(outDir, "report.partial.md"), R.reportMarkdown(rp)); };
      const g = await exploreGraph(page, url, { isStopped: () => stopRequested, onProgress: partial, maxSteps: num("max-steps"), maxDepth: num("max-depth"), maxMinutes: num("max-minutes"), log: (l) => console.log(l), classifier,
        playbooks, data, evidenceDir: path.join(outDir, "evidence"), survey: !!f.survey || !!f.plan,
        // WICE: worker lanes in fresh contexts with the same scope blocking; a supplied test plan; pages known from earlier runs.
        openContext: async (oc: { storageState?: unknown }) => { const c = await browser.newContext({ viewport: { width: 1366, height: 850 }, acceptDownloads: false, ...(oc.storageState ? { storageState: oc.storageState as never } : {}) }); await c.route("**/*", (r) => { try { assertInScope(r.request().url(), scope); return r.continue(); } catch { return r.abort("blockedbyclient"); } }); return { page: await c.newPage(), close: () => c.close() }; },
        workers: num("workers"), maxPages: num("max-pages"), regressionDir: path.join(outDir, "regression"),
        plan: f.plan ? (await import("@qa/runner/explore/plan.ts")).parsePlan(path.resolve(String(f.plan))) : undefined,
        previousPages: K ? (await K.pages(workspaceId, L.siteOf(url))).map((x) => ({ path: x.path, pageId: x.pageId, fingerprint: x.fingerprint, inventory: x.inventory as import("@qa/runner/explore/survey.ts").PageInventory, results: x.results as Record<string, string> | undefined, since: x.updatedAt, runId: x.runId })) : undefined, orders: orders as "off" | "cod" | "test" | "auto", logoutAtEnd: !f["no-logout"], maxAiUsd: num("max-ai-usd"), replay: replayOf, signIn,
        ...(replayOf ? { maxSteps: num("max-steps") ?? replayOf.edges.length + 1 } : {}) });
      fs.writeFileSync(path.join(outDir, "graph.json"), JSON.stringify(g, null, 2));
      fs.writeFileSync(path.join(outDir, "graph.md"), toMarkdown(g));
      const report = R.buildReport(g);
      fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));
      fs.writeFileSync(path.join(outDir, "report.md"), R.reportMarkdown(report));
      fs.writeFileSync(path.join(outDir, "decisions.jsonl"), R.decisions(g));
      const surveyFiles = (await import("@qa/runner/explore/survey.ts")).writeSurveyFiles(outDir, g.survey);
      for (const f of ["report.partial.json", "report.partial.md"]) fs.rmSync(path.join(outDir, f), { force: true }); // the full report replaces it
      const c = coverage(g);
      console.log(`\n${g.states.length} state(s), ${g.edges.length} action(s), coverage ${c.percent}% (${c.acted}/${c.controls - c.blocked}; ${c.blocked} blocked, ${c.needsData} need form data, ${c.skipped} skipped); stopped: ${g.stoppedBecause}`);
      console.log(`elements: ${report.summary.elements.pass} pass, ${report.summary.elements.fail} fail, ${report.summary.elements.skipped} skipped${g.logout ? `; logout: ${g.logout.note}` : ""}${g.ai ? `; AI: ${g.ai.calls} call(s), $${g.ai.usd}${g.ai.budgetSpent ? " (budget spent)" : ""}` : ""}`);
      if (g.signIn) console.log(`sign-in: ${g.signIn.note}`);
      if (g.replay) for (const x of g.replay.steps) console.log(`replay: recorded step ${x.recorded} -> ${x.result}${x.note ? ` (${x.note})` : ""}`);
      if (g.playbooks) console.log(`playbooks: ${g.playbooks.names.join(", ") || "none"} (${g.playbooks.source})${g.data ? `; form data seed ${g.data.seed} (${g.data.locale})` : ""}`);
      for (const x of g.findings ?? []) console.log(x.kind === "fail" ? `FAIL   ${x.playbook}/${x.check} at step ${x.step} on "${x.elementName}": expected ${x.expected}; got ${x.actual}` : `ABSENT ${x.playbook}/${x.check}: ${x.description}`);
      if (g.labels) console.log(`labels: ${g.labels.rule} by rule, ${g.labels.model} by the model, ${g.labels.unknown} unknown${g.labels.modelConfigured ? ` (${g.labels.calls} model call(s), ${g.labels.failedCalls} failed)` : " (no model configured)"}`);
      if (K) {
        const r = await L.recordRun(K, g, { workspaceId, startedAt });
        if (g.survey?.pagesToSave?.length) await K.savePages(workspaceId, L.siteOf(url), g.survey.pagesToSave.map((x) => ({ ...x, runId: r.runId })));
        console.log(`knowledge: run ${r.runId} saved; learnt ${r.verified} verified label(s), ${r.unverified} unverified (not reused)${r.keptHuman ? `; ${r.keptHuman} label(s) set by people kept` : ""}`);
        await K.close();
      }
      if (g.survey) console.log(`walk-through: ${g.survey.siteMap?.pages.length ?? 0} page(s) in the site map; test cases: ${g.survey.results.filter((r) => r.result === "pass").length} pass, ${g.survey.results.filter((r) => r.result === "fail").length} fail of ${g.survey.cases.length} (${g.survey.caseSource})`);
      console.log(`written: ${["report.md", "report.json", "decisions.jsonl", "graph.json", "graph.md", ...surveyFiles].map((x) => path.relative(process.cwd(), path.join(outDir, x))).join(", ")}`);
    } finally { await browser.close(); }
  } else if (cmd === "knowledge") {
    // The knowledge store: what explore runs learnt per site, people's corrections, and the dataset export.
    // Words that are not flags and not a flag's value, in order: the subcommand, then its arguments.
    const pos: string[] = [];
    for (let i = 0; i < rest.length; i++) { if (rest[i].startsWith("--")) { if (rest[i + 1] && !rest[i + 1].startsWith("--")) i++; } else pos.push(rest[i]); }
    const [sub = "", ...args] = pos;
    const usage = "usage: qa knowledge sites | labels <domain> [--source human|verified|llm_unverified] | label <domain> <element key> <intent> --by <name> [--note text] | unlabel <domain> <element key> --by <name> | corrections [domain] | export --out file.jsonl [--domain d]   (all: [--workspace id] [--sqlite file])";
    const { openKnowledge } = await import("@qa/data/knowledge.ts");
    const K = await openKnowledge({ sqliteFile: f.sqlite ? String(f.sqlite) : undefined });
    const ws = f.workspace ? String(f.workspace) : "";
    try {
      console.log(`knowledge store: ${K.where}${ws ? ` (workspace ${ws})` : ""}`);
      if (sub === "sites") {
        const s = await K.sites(ws);
        if (!s.length) console.log("nothing learnt yet: run qa explore first");
        for (const x of s) console.log(`${x.domain.padEnd(40)} ${String(x.labels).padStart(5)} label(s): ${x.human} by people, ${x.verified} verified, ${x.unverified} unverified; ${x.runs} run(s)${x.lastRun ? `, last ${x.lastRun.slice(0, 16).replace("T", " ")}` : ""}`);
      } else if (sub === "labels") {
        if (!args[0]) throw new Error(usage);
        const want = f.source ? String(f.source) : undefined;
        for (const l of (await K.labels(ws, args[0].toLowerCase())).filter((x) => !want || x.source === want))
          console.log(`${l.elementKey.padEnd(44)} ${l.intent.padEnd(22)} ${l.source.padEnd(15)} ${JSON.stringify(l.name.slice(0, 36)).padEnd(40)} ${l.role}${l.source === "verified" ? `  (${l.verifiedRuns} run(s), ${l.lastVerifiedAt?.slice(0, 10)})` : l.source === "human" ? `  (by ${l.updatedBy})` : ""}`);
      } else if (sub === "label") {
        const [domain, key, intent] = args;
        if (!domain || !key || !intent) throw new Error(usage);
        const { INTENTS } = await import("@qa/runner/explore/classify.ts");
        if (!(INTENTS as readonly string[]).includes(intent)) throw new Error(`"${intent}" is not an intent; choose one of: ${INTENTS.join(", ")}`);
        if (!String(f.by ?? "").trim()) throw new Error("--by <name> is required: say who made the correction");
        const l = await K.correct({ workspaceId: ws, domain: domain.toLowerCase(), elementKey: key, intent, by: String(f.by), note: f.note ? String(f.note) : undefined });
        console.log(`${l.elementKey} on ${l.domain} is now ${l.intent} (set by ${l.updatedBy}); runs use it from now on and never overwrite it`);
      } else if (sub === "unlabel") {
        const [domain, key] = args;
        if (!domain || !key || !String(f.by ?? "").trim()) throw new Error(usage);
        console.log((await K.uncorrect(ws, domain.toLowerCase(), key, String(f.by))) ? `correction removed: ${key} is learnt by runs again` : `${key} has no correction on ${domain}`);
      } else if (sub === "corrections") {
        for (const c of await K.corrections(ws, args[0]?.toLowerCase())) console.log(`${c.at.slice(0, 16).replace("T", " ")}  ${c.domain}  ${c.elementKey}  ${c.oldIntent ?? "(none)"} -> ${c.intent}  by ${c.by}${c.note ? `: ${c.note}` : ""}`);
      } else if (sub === "export") {
        if (!f.out) throw new Error(usage);
        const rows = await K.exportRows(ws, f.domain ? String(f.domain).toLowerCase() : undefined);
        fs.writeFileSync(String(f.out), rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
        console.log(`exported ${rows.length} row(s) (${rows.filter((r) => r.source === "verified").length} verified step(s), ${rows.filter((r) => r.source === "human").length} label(s) set by people) to ${f.out}`);
      } else throw new Error(usage);
    } finally { await K.close(); }
  } else if (cmd === "browsers") {
    // Every browser target, and whether it can be used from here; --check <url> opens the page on each one.
    const T = await import("@qa/runner/browsers/targets.ts");
    const { redactText } = await import("@qa/core/redaction.ts");
    const want = f.targets ? String(f.targets).split(",").map((x) => x.trim()) : undefined;
    const list = T.allTargets().filter((t) => !want || want.includes(t.id));
    const rows: { id: string; ok: boolean; note: string }[] = [];
    for (const t of list) { const a = await T.availability(t.id); rows.push({ id: t.id, ok: a.ok, note: a.ok ? t.label : a.reason ?? "unavailable" }); console.log(`${a.ok ? "ready " : "  -   "} ${t.id.padEnd(30)} ${t.kind.padEnd(9)} ${t.real ? "real" : "test"}  ${redactText(a.ok ? t.label : `${t.label}: ${a.reason}`)}`); }
    if (f.check) {
      const url = String(f.check), host = new URL(url).hostname;
      const scope: Scope = { allowedHosts: [host], allowPrivate: !!f["allow-private"], authorizedBy: String(f["authorized-by"] ?? "") };
      if (!scope.authorizedBy.trim()) throw new Error("--authorized-by is required with --check");
      const { assertInScope } = await import("@qa/core/scope.ts"); assertInScope(url, scope);
      const outDir = path.resolve(String(f.out ?? "runs"), `browsers-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}`); fs.mkdirSync(outDir, { recursive: true });
      console.log(`\nopening ${url} on each ready target (screenshots in ${path.relative(process.cwd(), outDir)})`);
      for (const r of rows.filter((x) => x.ok)) {
        const t0 = Date.now();
        try {
          const o = await T.openTarget(r.id);
          try {
            const ctx = o.browser ? await o.browser.newContext({ viewport: { width: 1280, height: 800 } }) : await o.context!({});
            await T.guardScope(ctx, scope);
            const page = await ctx.newPage(); await page.goto(url, { waitUntil: "load", timeout: 45_000 });
            const ua = await page.evaluate(() => navigator.userAgent), title = await page.title();
            // A busy machine can make one capture fail ("Unable to capture screenshot"): try twice more before giving up.
            const file = path.join(outDir, `${r.id.replace(/[^a-z0-9-]+/gi, "-")}.png`);
            for (let k = 1; ; k++) { try { await page.screenshot({ path: file, timeout: 15_000 }); break; } catch (e) { if (k >= 3) throw e; await page.waitForTimeout(700 * k); } }
            if (o.browser) await ctx.close();
            console.log(`  ok    ${r.id.padEnd(30)} ${o.version.padEnd(22)} ${Date.now() - t0} ms  "${title}"  ${ua}`);
          } finally { await o.close(); }
        } catch (e) { console.log(`  FAIL  ${r.id.padEnd(30)} ${redactText((e as Error).message.split("\n")[0].slice(0, 160))}`); }
      }
    }
  } else if (cmd === "mock-jira") {
    const { startMockJira } = await import("@qa/reports/mock-jira.ts");
    const m = await startMockJira(Number(f.port ?? 8090), { email: process.env.MOCK_JIRA_EMAIL, token: process.env.MOCK_JIRA_TOKEN });
    console.log(`mock Jira (REST v3) on ${m.url} — project QA, issue types Bug/Task; sign in as ${m.email} with token from MOCK_JIRA_TOKEN (default: mock-jira-token)`);
  } else if (cmd === "worker" || cmd === "serve") {
    // The API and the worker are their own apps: started as child processes, not imported (no app depends on another).
    const { spawn } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const main = fileURLToPath(new URL(cmd === "serve" ? "../../api/src/main.ts" : "../../worker/src/main.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", main, ...(cmd === "serve" ? ["--port", String(f.port ?? process.env.PORT ?? 8080)] : [])], { stdio: "inherit", env: process.env });
    await new Promise<void>((resolve) => child.on("exit", (code) => { process.exitCode = code ?? 0; resolve(); }));
  } else {
    console.log("usage: qa run --config <qa.config.json> --repo <dir> --authorized-by <text> [--allow-private] [--start] [--fixed] [--isolation local|docker] [--zap] [--project name] [--revision sha]\n            [--catalog [--catalog-file <file>] [--cases all|public]]\n       qa discover --config <qa.config.json> --authorized-by <text> [--account <name>] [--max-pages 50] [--max-depth 4] [--max-seconds 600] [--max-actions 1000]\n                   [--vault-email <secret name> --vault-password <secret name> --workspace <id>] [--allow-hosts a,b] [--watch]\n       qa catalog generate|diff|review|approve|show --site <targets/site> [--approved-by <name>]\n       qa visual approve --repo <dir> --run <run folder> [--browser chromium|firefox|webkit] [--viewport desktop|tablet|phone] [--route /path]\n       qa enumerate <url> --authorized-by <text> [--allow-private] [--out file.json] [--no-expand]\n       qa explore <url> --authorized-by <text> [--allow-private] [--out dir] [--max-steps 200] [--max-depth 6] [--max-minutes 15]\n                [--playbook auth,ecommerce] [--seed n] [--locale en_IN] [--no-fill] [--no-ai] [--no-learn] [--workspace id]\n                [--orders off|cod|test|auto] [--no-logout] [--max-ai-usd n] [--replay <run folder>]\n                [--sign-in signup | --sign-in account --login-email <email> --login-password-env <VAR>]\n       qa knowledge sites | labels <domain> | label <domain> <key> <intent> --by <name> | unlabel <domain> <key> --by <name> | corrections | export --out f.jsonl\n       qa serve [--port 8080]");
    process.exit(cmd ? 1 : 0);
  }
}
main().catch((e) => { console.error("error:", e.message ?? e); process.exit(1); });

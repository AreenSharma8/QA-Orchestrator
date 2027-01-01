import path from "node:path";
import { NAME_SHIM } from "./discovery/discover.ts";
import type { Page } from "playwright";
import { isPrivateHost } from "@qa/core/scope.ts";
import { BODY_LIMIT, isMainFrame } from "./live-shared.ts";
import { recordLaneHttp } from "./lane-http.ts";
import { scrubHeaders, scrubText } from "@qa/core/scrub.ts";
import type { NetEntry } from "@qa/data/bus.ts";
import { appendSteady, writeSteady } from "@qa/core/files.ts";
import { casesRun, uniqueFailures } from "@qa/core/coverage.ts";
import { exploreBudgetMin, scanProfile } from "@qa/core/scan-profile.ts";
import { moduleById } from "@qa/core/modules.ts";
import fs from "node:fs";
import type { LiveState } from "./live-context.ts";

/** Explore every control: the walk-through of the whole site, control by control within the scan profile, and what it learnt for the next run. */
export async function exploreSite(live: Pick<LiveState, "inp" | "stage" | "step" | "browser" | "sandbox" | "allowPrivate" | "onSite" | "reqId" | "secrets" | "net" | "defect" | "moduleStat" | "modulesSel" | "chk" | "page" | "coverage" | "perfPlan" | "sitePages" | "changedPages" | "exploreSignedIn">): Promise<void> {
  const { inp, stage, step, browser, allowPrivate, onSite, secrets, net, defect, moduleStat, modulesSel, chk, coverage, sitePages, changedPages } = live;
  if (inp.plan.flows.includes("explore")) {
    stage("Explore every control");
    const { exploreGraph } = await import("./explore/crawl.ts");
    const { TestData } = await import("./explore/data.ts");
    const R = await import("./explore/report.ts");
    const dir = path.join(inp.outDir, "explore");
    let stopped = false;
    const poll = setInterval(() => { void inp.isCancelled().then((c) => { if (c) stopped = true; }, () => {}); }, 2000);
    try {
      step(`Explore · ${inp.credentials ? "signing in with the test account" : inp.plan.flows.includes("auth") ? "signing in with a new test account it creates" : "testing signed out (no login or sign-up page)"}, then acting on every control once, with checks after each action`);
      // The knowledge store (Postgres, as the app's database): what earlier runs learnt about this site, reused here,
      // and this run's verified results saved afterwards.
      const L = await import("./explore/learn.ts");
      const K = process.env.DATABASE_URL ? await import("@qa/data/knowledge.ts").then((m) => m.openKnowledge({ postgres: true })).catch(() => undefined) : undefined;
      const knowledge = K ? await L.classifierFor(K, inp.workspaceId ?? "", L.siteOf(inp.target)).catch(() => undefined) : undefined;
      if (knowledge) step(`Explore · knowledge: ${knowledge.known} label(s) known for ${L.siteOf(inp.target)} (${knowledge.human} set by people, ${knowledge.verified} verified)`);
      const startedAt = new Date();
      // WICE: pages recorded by earlier runs (reused while unchanged), and fresh contexts for the worker lanes and for
      // verification, with this run's own scope blocking (private hosts, leaving the site).
      const domain = L.siteOf(inp.target);
      // Full retest (release sign-off): no page is reused, so every page is inspected fresh this run.
      const previousPages = K && !inp.plan.fullRetest ? (await K.pages(inp.workspaceId ?? "", domain).catch(() => [])).map((x) => ({ path: x.path, pageId: x.pageId, fingerprint: x.fingerprint, inventory: x.inventory as import("./explore/survey.ts").PageInventory, results: x.results as Record<string, string> | undefined, since: x.updatedAt, runId: x.runId })) : [];
      if (inp.plan.fullRetest) step("Full retest · every page is re-inspected this run (unchanged pages are not reused)", "info");
      if (previousPages.length) step(`Explore · ${previousPages.length} page(s) known from earlier runs: unchanged ones are reused, not inspected again`);
      const openContext = async (oc: { storageState?: unknown }) => {
        const c = await browser.newContext({ viewport: { width: inp.profile.width, height: inp.profile.height }, isMobile: inp.profile.mobile, hasTouch: inp.profile.mobile, locale: "en-US", timezoneId: "UTC", ...(oc.storageState ? { storageState: oc.storageState as never } : {}) });
        await c.addInitScript(NAME_SHIM);
        let lp: Page | undefined;
        await c.route("**/*", (route) => {
          try { // never throws: an error here would end the worker process
            const r = route.request(); let host = "";
            try { host = new URL(r.url()).hostname; } catch { return route.continue().catch(() => {}); }
            if (/^(data|blob):/.test(r.url())) return route.continue().catch(() => {});
            if (isPrivateHost(host) && !allowPrivate) return route.abort("blockedbyclient").catch(() => {});
            if (r.isNavigationRequest() && isMainFrame(r, lp) && !onSite(r.url())) return route.abort("blockedbyclient").catch(() => {});
            return route.continue().catch(() => {});
          } catch { return route.continue().catch(() => {}); }
        });
        lp = await c.newPage();
        // The walk-through lanes report HTTP errors too (4xx/5xx and dropped requests), not only the main window.
        // Successful API calls are kept (light, no bodies) as evidence of coverage: a fixed endpoint is resolved
        // only when a run called it again and it answered fine.
        recordLaneHttp(lp, {
          nextId: () => ++live.reqId, onSite, bodyLimit: BODY_LIMIT, scrub: (t) => scrubText(t, secrets)!, scrubHeaders: (h) => scrubHeaders(h, secrets) ?? {},
          onEntry: (e) => { net.push(e as NetEntry); inp.emit({ type: "net", entry: e as NetEntry }); appendSteady(path.join(inp.outDir, "network.jsonl"), JSON.stringify(e) + "\n"); },
          onDefect: (d) => defect(d, false),
        });
        return { page: lp, close: () => c.close() };
      };
      let lastWice = 0;
      let wiceLater: ReturnType<typeof setTimeout> | undefined;
      const wice = (pg: import("./explore/graph.ts").ExploreGraph) => {
        // At most one update a second, and the last one is always sent (a trailing update after a quiet second).
        if (Date.now() - lastWice < 1000) { clearTimeout(wiceLater); wiceLater = setTimeout(() => wice(pg), 1100); return; }
        clearTimeout(wiceLater); lastWice = Date.now();
        const acted = pg.states.reduce((n, st) => n + st.elements.filter((e) => e.status === "acted" || e.status === "covered").length, 0);
        moduleStat("functional", { "pages": pg.survey?.siteMap?.pages.length ?? 0, "checked this run": pg.survey?.siteMap?.pages.filter((x) => !x.light && !x.reused).length ?? 0, "controls explored": acted, "explorer steps": pg.steps });
        const m = pg.survey?.siteMap, res = pg.survey?.results ?? [], cs = pg.survey?.cases ?? [];
        inp.emit({ type: "wice", progress: { pages: m?.pages.length ?? 0, inspected: m?.pages.filter((p) => !p.light).length ?? 0, light: m?.pages.filter((p) => p.light).length ?? 0, reused: m?.pages.filter((p) => p.reused).length ?? 0,
          // Checked in this run (reused = unchanged since the last run, not opened again), and failures per distinct problem.
          inspectedNow: m?.pages.filter((p) => !p.light && !p.reused).length ?? 0, problems: uniqueFailures(res).problems, casesRun: casesRun(res).cases,
          elements: pg.states.reduce((n, s) => n + s.elements.length, 0), components: m?.components?.length ?? 0, cases: cs.length, executed: res.filter((r) => r.result !== "skipped").length,
          passed: res.filter((r) => r.result === "pass").length, failed: res.filter((r) => r.result === "fail").length, skipped: res.filter((r) => r.result === "skipped").length,
          deferred: cs.filter((c) => c.decision?.outcome === "DEFER").length, a11y: cs.filter((c) => c.type === "a11y").length, ms: pg.ms } });
      };
      // The scan profile fixes the amount of work (env settings still override, for experiments).
      const prof = scanProfile(inp.plan.scanProfile);
      step(`Scan profile: ${prof.label} — ${prof.summary}`);
      step(`Testing modules: ${[...modulesSel].map((m) => moduleById(m)?.label ?? m).join(", ")}`);
      // Time kept for the modules that run after the walk-through (SEO, the security check), as for Lighthouse.
      const endReserve = (chk.seo ? 90_000 : 0) + (inp.plan.flows.includes("security") ? 120_000 : 0);
      // Full retest keeps enough time for Lighthouse on more pages (up to 20); otherwise the profile's few key pages.
      const lhPages = !chk.lighthouse || process.env.QA_LIGHTHOUSE === "0" ? 0 : Math.max(0, Math.min(inp.plan.fullRetest ? 20 : 10, Number(process.env.QA_LIGHTHOUSE_PAGES ?? (inp.plan.fullRetest ? 20 : prof.lighthousePages)))), lhReserve = lhPages * (15_000 + 20_000 * Math.max(1, Math.min(5, Number(process.env.QA_LIGHTHOUSE_RUNS ?? 3))));
      const g = await exploreGraph(live.page!, inp.target, {
        coverage, auditNewStates: chk.a11y, openContext, sandbox: live.sandbox, workers: Number(process.env.QA_WORKERS ?? prof.workers), previousPages, maxPages: Number(process.env.QA_SURVEY_MAX_PAGES ?? prof.maxPages), regressionDir: path.join(dir, "regression"),
        maxSteps: chk.functional ? prof.maxSteps : 0, maxDepth: prof.maxDepth, lookOnly: prof.lookOnly, checks: { a11y: chk.a11y, functional: chk.functional },
        // Without functional testing: pages are checked as a visitor (no account, no journey, no orders).
        ...(chk.functional ? {} : { site: false as const }),
        onAgents: (a) => inp.emit({ type: "agents", agents: a }),
        // Lighthouse (QA_LIGHTHOUSE=0 turns it off) audits QA_LIGHTHOUSE_PAGES key pages before logging out: the
        // explore phase stops that much earlier (about 40 s a page) so the audits fit in the run's time.
        isStopped: () => stopped || Date.now() > inp.deadline - 60_000 - lhReserve - endReserve,
        // The explorer's own budget (core/scan-profile.ts), within what the run has left.
        maxMinutes: Math.max(2, Math.min(exploreBudgetMin(scanProfile(inp.plan.scanProfile).name, process.env, previousPages.length), Math.floor((inp.deadline - lhReserve - endReserve - Date.now()) / 60_000) - 2)),
        ...(lhPages ? { lighthouse: { pages: lhPages, deadline: inp.deadline - 30_000, defer: true } } : {}), // audited in the Performance phase
        log: (l) => step(`Explore · ${l}`, /check\(s\) failed/.test(l) ? "fail" : "info"),
        classifier: knowledge?.classifier, survey: true,
        signIn: !chk.functional ? undefined : inp.credentials ? { mode: "account", email: inp.credentials.username, password: inp.credentials.password, name: inp.credentials.name, signup: inp.plan.signupFirst ? "first" : inp.plan.allowSignup ? "if_missing" : undefined } : { mode: "signup" },
        data: new TestData(), evidenceDir: path.join(dir, "evidence"),
        onProgress: (pg) => { wice(pg); try { fs.mkdirSync(dir, { recursive: true }); writeSteady(path.join(dir, "report.partial.md"), R.reportMarkdown(R.buildReport(pg))); } catch { /* best effort */ } }, orders: inp.plan.testPayments ? "auto" : inp.plan.allowPlaceOrder ? "cod" : "off",
      });
      fs.mkdirSync(dir, { recursive: true });
      const report = R.buildReport(g);
      writeSteady(path.join(dir, "report.json"), JSON.stringify(report, null, 2));
      writeSteady(path.join(dir, "report.md"), R.reportMarkdown(report));
      writeSteady(path.join(dir, "decisions.jsonl"), R.decisions(g));
      writeSteady(path.join(dir, "graph.json"), JSON.stringify(g, null, 2));
      if (g.perf) writeSteady(path.join(dir, "lighthouse.json"), JSON.stringify(g.perf, null, 2));
      live.perfPlan = g.perfPlan;
      // Every page of the site map, and the ones that changed (or are new) since the last run: Lighthouse and the
      // cross-browser grid check those first (core/page-rotation.ts).
      for (const pg of g.survey?.siteMap?.pages ?? []) if ((pg.status ?? 200) < 400) { sitePages.add(pg.path); if (!pg.reused) changedPages.add(pg.path); }
      const { writeSurveyFiles } = await import("./explore/survey.ts");
      if (writeSurveyFiles(dir, g.survey).length) step(`Explore · walk-through: ${g.survey!.siteMap?.pages.length ?? 0} page(s) in the site map; ${g.survey!.results.filter((r) => r.result === "pass").length} of ${g.survey!.cases.length} test case(s) passed`, g.survey!.results.some((r) => r.result === "fail") ? "warn" : "pass");
      if (report.ledger) { const l = report.ledger; inp.emit({ type: "wice", progress: { pages: l.pages.discovered, inspected: l.pages.inspected, light: l.pages.light, reused: l.pages.reused, inspectedNow: l.pages.inspectedNow, problems: l.tests.problems, casesRun: l.tests.casesRun, elements: l.elements.discovered, components: l.components.shared, cases: l.tests.planned, executed: l.tests.executed, passed: l.tests.passed, failed: l.tests.failed, skipped: l.tests.skipped, deferred: l.tests.deferred, a11y: l.accessibility.violations.critical + l.accessibility.violations.serious + l.accessibility.violations.moderate + l.accessibility.violations.minor, confirmed: l.findings.confirmed, suspected: l.findings.suspected, notReproduced: l.findings.not_reproduced, unverified: l.findings.unverified, regression: l.regression.written, ms: g.ms } }); }
      if (K) {
        try {
          const r = await L.recordRun(K, g, { workspaceId: inp.workspaceId ?? "", startedAt }); step(`Explore · knowledge: run saved to the database (${r.verified} verified label(s) learnt)`);
          if (g.survey?.pagesToSave?.length) { await K.savePages(inp.workspaceId ?? "", domain, g.survey.pagesToSave.map((x) => ({ ...x, runId: r.runId }))); step(`Explore · knowledge: ${g.survey.pagesToSave.length} page(s) remembered for the next run (an unchanged page is reused, not inspected again)`); }
        } catch (e) { step(`Explore · knowledge: could not save the run (${(e as Error).message.slice(0, 120)})`, "warn"); } finally { await K.close().catch(() => {}); }
      }
      fs.rmSync(path.join(dir, "report.partial.md"), { force: true }); // the full report replaces it
      for (const f of g.findings ?? []) {
        const shot = f.screenshot ? path.relative(inp.outDir, f.screenshot).split(path.sep).join("/") : undefined;
        const title = f.playbook === "site" && f.check === "login_gate" ? `Opens without signing in: ${f.elementName}`
          : f.playbook === "journey" ? `Journey · ${(f.description ?? f.check).slice(0, 70)}: ${(f.actual ?? "").slice(0, 70)}`
          : f.playbook === "test_case" ? `Test case ${(f.description ?? f.check).slice(0, 80)}: ${(f.actual ?? "").slice(0, 70)}`
          : f.playbook === "survey" ? `Sign-up · ${(f.description ?? f.check).slice(0, 60)}: ${(f.actual ?? "").slice(0, 80)}`
          : f.playbook === "perf" ? `Page speed · ${f.elementName}: ${(f.actual ?? "").slice(0, 110)}`
          : `Explore: ${f.playbook}/${f.check} failed on "${(f.elementName ?? "").slice(0, 60)}"`;
        const v = f.verification, reg = f.regression?.file ? path.relative(inp.outDir, f.regression.file).split(path.sep).join("/") : undefined;
        const vtext = v ? `\nVerification: ${{ confirmed: "Confirmed", suspected: "Suspected", not_reproduced: "Not reproduced", unverified: "Unverified" }[v.label]} — ${v.note}${reg ? `\nRegression test: ${reg}` : ""}` : "";
        const impact = f.playbook === "a11y" ? /\((critical|serious|moderate|minor)\)/.exec(f.actual ?? "")?.[1] : undefined;
        const extra = { ...(v ? { verification: v.label, verificationNote: v.note } : {}), ...(reg ? { regression: reg } : {}),
          origin: { playbook: f.playbook, check: f.check, ...(f.elementName ? { element: f.elementName } : {}), ...(impact ? { impact } : {}) } };
        await defect(f.kind === "fail"
          ? { kind: "check_failed", title, detail: `${f.description ?? ""}\nExpected: ${f.expected}\nGot: ${f.actual}${vtext}`.trim(), url: f.url, ...(shot ? { screenshot: shot, highlighted: true } : {}), ...extra }
          : { kind: "check_failed", title: `Explore: missing ${f.description ?? f.check}`, detail: `The ${f.playbook} playbook expects this. ${f.actual}.${vtext}${shot ? "\nScreenshot: the start page the run searched from (nothing to ring: the content is not there)." : ""}`, url: f.url, ...(shot ? { screenshot: shot } : {}), ...extra }, false);
      }
      const c = report.summary;
      live.exploreSignedIn = !!g.signIn?.ok;
      step(`Explore · done: ${c.elements.pass} element(s) passed, ${c.elements.fail} failed, ${c.elements.skipped} skipped; ${c.failedChecks} failed check(s), ${c.absent} missing; coverage ${c.coverage.percent}%${g.signIn ? `; ${g.signIn.note}` : ""}`, c.failedChecks ? "fail" : "pass");
    } catch (e) { step(`Explore stopped: ${(e as Error).message.split("\n")[0].slice(0, 200)}`, "warn"); }
    finally { clearInterval(poll); }
  }
}

import { lighthouseRuns, scanProfile } from "@qa/core/scan-profile.ts";
import { loadLedger, markChecked, pickPages, rotationNote, saveLedger } from "@qa/core/page-rotation.ts";
import path from "node:path";
import { lighthouseAudit, perfFindings } from "./explore/perf.ts";
import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import { normalizeRoute } from "@qa/core/coverage-graph.ts";
import { interactionSummary, latencyRules } from "@qa/core/latency-rules.ts";
import type { LiveState } from "./live-context.ts";

/** Performance: Lighthouse on the pages whose turn it is, and the response to the run's own clicks (INP). */
export async function performanceModule(live: Pick<LiveState, "inp" | "sandbox" | "sitePages" | "perfPlan" | "changedPages" | "ledgerPath" | "rotations" | "step" | "extendRun" | "moduleStat" | "coverage" | "defect" | "interactions">): Promise<void> {
  const { inp, sitePages, changedPages, ledgerPath, rotations, step, extendRun, moduleStat, coverage, defect, interactions } = live;
    // Full retest: Lighthouse covers every site page this run (bounded to 20 so it fits the time); else the profile's key pages.
    const lhCap = process.env.QA_LIGHTHOUSE_PAGES ? Math.max(0, Number(process.env.QA_LIGHTHOUSE_PAGES)) : inp.plan.fullRetest ? Math.min(sitePages.size, 20) : Math.max(0, scanProfile(inp.plan.scanProfile).lighthousePages);
    if (live.perfPlan && sitePages.size && lhCap) {
      const rot = pickPages([...sitePages].filter((x) => !/\/(login|signin|sign-in|logout)\b/i.test(x)), changedPages, loadLedger(ledgerPath), "lighthouse", lhCap);
      rotations.push(rot); step(`Performance · ${rotationNote(rot, "Lighthouse")}`, "info");
      live.perfPlan.urls = rot.pick.map((x) => new URL(x, inp.target).toString());
    }
    if (live.perfPlan?.urls.length) {
      // Lighthouse on the key pages the explorer picked, with the signed-in state it saved (a site that ends the
      // session when the explorer logs out shows those pages as to a visitor).
      const tl = Date.now(), evid = path.join(inp.outDir, "explore", "evidence");
      extendRun(Date.now() + live.perfPlan.urls.length * 70_000);
      let audited = 0; moduleStat("performance", { "Lighthouse pages": `0 of ${live.perfPlan.urls.length}` });
      const perf = await lighthouseAudit(live.perfPlan.urls, { cdp: live.sandbox?.cdp, outDir: evid, storageState: live.perfPlan.storageState as never, deadline: inp.deadline - 30_000, say: (m) => { step(`Performance · ${m}`); if (/^Lighthouse · \//.test(m)) moduleStat("performance", { "Lighthouse pages": `${++audited} of ${live.perfPlan!.urls.length}` }); }, runs: lighthouseRuns(scanProfile(inp.plan.scanProfile).name) });
      fs.mkdirSync(path.join(inp.outDir, "explore"), { recursive: true });
      writeSteady(path.join(inp.outDir, "explore", "lighthouse.json"), JSON.stringify(perf, null, 2));
      for (const pg of perf) if (!pg.error) coverage.auditRoute(normalizeRoute(pg.url), "lighthouse", "page");
      saveLedger(ledgerPath, markChecked(loadLedger(ledgerPath), perf.filter((x) => !x.error).map((x) => x.path), "lighthouse"));
      const slow = perfFindings(perf);
      for (const { page: pg, problems } of slow) {
        const note = `${pg.runs && pg.runs > 1 ? `median of ${pg.runs} Lighthouse runs (performance scores ${pg.spread} points apart)` : "measured once"}${pg.benchmarkIndex ? `, host CPU benchmark ${pg.benchmarkIndex}` : ""}: lab measurements vary with the network, the server and the machine's load`;
        const shot = pg.screenshot ? path.relative(inp.outDir, pg.screenshot).split(path.sep).join("/") : undefined;
        await defect({ kind: "check_failed", title: `Page speed · ${pg.path}: ${problems.join("; ").slice(0, 110)}`, url: pg.url, ...(shot ? { screenshot: shot } : {}),
          detail: `Lighthouse (desktop) on ${pg.path}: ${problems.join("; ")}\nExpected: performance, SEO and best practices at least 50; LCP under 4 s, CLS under 0.25, TBT under 600 ms\nGot: ${problems.join("; ")}\nVerification: Suspected — ${note}`,
          verification: "suspected", verificationNote: note, origin: { playbook: "perf", check: "lighthouse", element: pg.path } }, false);
      }
      step(`Performance · Lighthouse: ${perf.filter((x) => !x.error).length} of ${live.perfPlan.urls.length} page(s) audited in ${Math.round((Date.now() - tl) / 1000)} s; ${slow.length} below the "poor" thresholds`, slow.length ? "warn" : "pass");
    } else step("Performance · Lighthouse: no key pages to audit in this run (the page timings of every inspected page are in the report)", "info");
  // INP (core/latency-rules.ts): the run's own interactions, per page. A poor value is a lab measurement: to verify.
  const pagesInp = interactionSummary(interactions);
  writeSteady(path.join(inp.outDir, "interaction.json"), JSON.stringify({ measured: interactions.length > 0, pages: pagesInp,
    note: interactions.length ? `${pagesInp.reduce((n, p) => n + p.interactions, 0)} interaction(s) on ${pagesInp.length} page(s)` : "no interactions in this run (a Quick scan does not click controls): INP not measured" }, null, 2));
  const poor = pagesInp.filter((p) => p.rating === "poor");
  step(interactions.length ? `INP · ${pagesInp.length} page(s) measured from the run's clicks; slowest ${pagesInp[0] ? `${pagesInp[0].inpMs} ms on ${pagesInp[0].path}` : "-"}${poor.length ? `; ${poor.length} poor` : ""}` : "INP · not measured: the run made no clicks", poor.length ? "warn" : "info");
  for (const p of poor) await defect({ kind: "check_failed", title: `Slow response to a click: ${p.path}`, url: new URL(p.path, inp.target).toString(), origin: { playbook: "latency", check: "interaction", element: p.path },
    detail: `Interaction to Next Paint ${p.inpMs} ms on ${p.path} (poor above ${latencyRules().inpMs.poor} ms; good up to ${latencyRules().inpMs.good} ms), from ${p.interactions} interaction(s). Slowest: "${p.slowest.target || "a control"}" took ${p.slowest.ms} ms until the next paint.\nExpected: the page responds within ${latencyRules().inpMs.good} ms\nGot: ${p.inpMs} ms` }, false);
}

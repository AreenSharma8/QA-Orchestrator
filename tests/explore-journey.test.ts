import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { Classifier } from "@qa/runner/explore/classify.ts";
import { exploreGraph } from "@qa/runner/explore/crawl.ts";
import { TestData } from "@qa/runner/explore/data.ts";
import { loadSiteProfile, siteDir, runJourney } from "@qa/runner/explore/journey.ts";
import { buildReport, reportMarkdown } from "@qa/runner/explore/report.ts";
import type { ExploreGraph } from "@qa/runner/explore/graph.ts";

/**
 * Site profiles: the login gate (pages that must require signing in) and the guided journey (visit and list pages,
 * layout on a phone and a desktop, items of a section, filters, sorting, add to cart, the bag, the footer). On the
 * fixture's gated shop (/gate/k/*), which has a page that forgot to require signing in, a page too wide for a phone,
 * a broken footer link, and sorting that can be switched to wrong.
 */
let site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser, g: ExploreGraph;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-journey-")), sites = path.join(tmp, "sites");
const profile = `site: 127.0.0.1
require_sign_in: [/gate/k/home, /gate/k/collection, /gate/open]
journey:
  - visit: [/gate/k/home, /gate/k/wide]
  - open_items: { section: "latest collection", count: 2, path: /gate/k/home }
  - filters: { path: /gate/k/collection }
  - sort: { path: /gate/k/collection }
  - add_to_cart: {}
  - cart: {}
  - footer: { path: /gate/k/home }
explore_rest: false
`;
const run = async () => {
  const p = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  try { return await exploreGraph(p, `${site.url}/gate/login`, { classifier: new Classifier({ model: false }), data: new TestData({ seed: 3 }), playbooks: ["auth"], signIn: { mode: "signup" }, site: loadSiteProfile("127.0.0.1", sites)!, evidenceDir: path.join(tmp, "ev") }); } finally { await p.close(); }
};
before(async () => {
  for (const k of ["QA_LLM_BASE_URL", "QA_LLM_MODEL"]) delete process.env[k];
  fs.mkdirSync(sites, { recursive: true }); fs.writeFileSync(path.join(sites, "127.0.0.1.yaml"), profile);
  site = await startExploreSite(); browser = await chromium.launch();
  g = await run();
});
after(async () => { await browser?.close(); site?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
const step = (name: RegExp) => g.site!.journey.filter((j) => name.test(j.name));

test("site profile: read from playbooks/sites/<host>.yaml; mistakes are named", () => {
  const p = loadSiteProfile("127.0.0.1", sites)!;
  assert.deepEqual([p.requireSignIn, p.journey.length, p.exploreRest], [["/gate/k/home", "/gate/k/collection", "/gate/open"], 7, false]);
  assert.equal(loadSiteProfile("nowhere.test", sites), undefined);
  fs.writeFileSync(path.join(sites, "bad.test.yaml"), "journey:\n  - teleport: {}\n");
  assert.throws(() => loadSiteProfile("bad.test", sites), /bad\.test\.yaml journey\[0\]: a step is one of visit, open_items/);
  assert.ok(loadSiteProfile("shop.example.com"), "the example profile ships with the code");
  const priv = path.join(tmp, "private-sites"); fs.mkdirSync(priv, { recursive: true }); fs.writeFileSync(path.join(priv, "real.test.yaml"), "journey: []\n");
  assert.equal(siteDir("www.real.test", priv), priv, "a real site's files are read from the private folder");
  assert.notEqual(siteDir("other.test", priv), priv);
});

test("login gate: checked while signed out; a page that opens without signing in is a defect with its screenshot", () => {
  assert.deepEqual(g.site!.loginGate.map((r) => [r.name, r.result]), [["Signed out: /gate/k/home", "pass"], ["Signed out: /gate/k/collection", "pass"], ["Signed out: /gate/open", "fail"]]);
  const f = g.findings!.find((x) => x.check === "login_gate")!;
  assert.match(f.actual!, /\/gate\/open opened \(\/gate\/open\) without signing in/);
  assert.ok(f.screenshot && fs.statSync(f.screenshot).size > 1000);
  assert.equal(g.signIn!.ok, true, "and then the run signed in");
});

test("journey: pages visited once and listed; the page too wide for a phone is a layout defect, ringed", () => {
  const home = step(/^Open \/gate\/k\/home$/)[0], wide = step(/^Open \/gate\/k\/wide$/)[0];
  assert.equal(home.result, "pass"); assert.match(home.details[0], /\d+ control\(s\): \d+ link\(s\)/); assert.match(home.details.join(" "), /layout fine on a phone and a desktop/);
  assert.equal(wide.result, "fail"); assert.match(wide.details.join(" "), /phone: content wider than the screen \(9\d\dpx > 3\d\dpx/);
  const lay = g.findings!.find((x) => x.check === "layout")!;
  assert.ok(lay.screenshot && fs.statSync(lay.screenshot).size > 1000, "the screenshot is attached");
});

test("journey: items of a section open; filters narrow and restore the list; sorting by price is checked", () => {
  assert.match(step(/Items of "latest collection"/)[0].details[0], /opened 2: Men Cotton Shirt, Women Silk Saree/);
  // On a phone, a tablet and a desktop, the same result.
  const fs3 = step(/^Filters \(/);
  assert.deepEqual(fs3.map((f) => [f.name, f.result]), [["Filters (phone, 390px)", "pass"], ["Filters (tablet, 768px)", "pass"], ["Filters (desktop, 1366px)", "pass"]], JSON.stringify(fs3));
  for (const f of fs3) assert.deepEqual(f.details, ["4 item(s) without a filter", '"Men": 1 item(s) (1 named like it)', '"Women": 2 item(s) (2 named like it)', '"Kids": 1 item(s) (1 named like it)']);
  const s = step(/^Sorting$/)[0];
  assert.equal(s.result, "pass"); assert.match(s.details.join(" "), /"Price: Low to High": 4 price\(s\) 599, 799, 1299, 2499/);
});

test("journey: add to cart picks a size; the bag holds the item; the footer's broken link and contact links are reported", () => {
  const add = step(/^Add to cart$/)[0];
  assert.equal(add.result, "pass", JSON.stringify(g.findings!.find((x) => x.check === "add_to_cart"))); assert.match(add.details[0], /size S: cart 0 → 1; message "Added to cart"/);
  assert.equal(step(/^Cart$/)[0].result, "pass");
  // The bag's + and − : the quantity and the total follow.
  const qty = step(/^Quantity \+ and −$/)[0];
  assert.equal(qty.result, "pass", JSON.stringify(qty));
  assert.deepEqual(qty.details, ["+: quantity 1 → 2, total 799 → 1598", "−: quantity 2 → 1, total 1598 → 799"]);
  const foot = step(/^Footer links$/)[0];
  assert.equal(foot.result, "fail");
  assert.match(foot.details.join(" | "), /Shipping Information → \/gate\/k\/missing \("Page not found"\) — NOT FOUND/);
  assert.match(foot.details.join(" | "), /phone \+919876543210: well formed/);
  assert.match(foot.details.join(" | "), /email hello@lotus\.example: well formed; opening it hands over to the computer's mail app/);
  assert.ok(g.findings!.some((x) => x.check === "footer" && x.screenshot), "the broken link has a screenshot");
});

test("report: the login gate and the journey have their own sections; the run logged out at the end", () => {
  const md = reportMarkdown(buildReport(g));
  assert.match(md, /## Login gate \(127\.0\.0\.1\.yaml\)/); assert.match(md, /## Journey \(127\.0\.0\.1\.yaml\)/);
  assert.match(md, /\| Signed out: \/gate\/open \| \*\*fail\*\* \|/);
  assert.equal(g.edges.length <= 2, true, "explore_rest: false, so only the logout at the end is an action");
});

test("a wrong sort order is caught", async () => {
  site.settings.sortBroken = true;
  try {
    const p = await browser.newPage({ viewport: { width: 1366, height: 850 } });
    const only = { ...loadSiteProfile("127.0.0.1", sites)!, requireSignIn: [], journey: [{ sort: { path: "/gate/k/collection" } }] } as never;
    const r = await exploreGraph(p, `${site.url}/gate/login`, { classifier: new Classifier({ model: false }), data: new TestData({ seed: 4 }), signIn: { mode: "signup" }, site: only, evidenceDir: path.join(tmp, "ev2"), logoutAtEnd: false });
    await p.close();
    const bad = r.findings!.find((x) => x.check === "sort")!;
    assert.match(bad.actual!, /prices in this order: 2499, 1299, 799, 599/);
    assert.ok(bad.screenshot);
  } finally { site.settings.sortBroken = false; }
});

test("signing in failed on a site that needs it: the journey's steps are skipped, not reported as the site's defects", async () => {
  const prof = loadSiteProfile("127.0.0.1", sites)!;
  const p = await browser.newPage();
  try {
    const r = await runJourney(prof, { page: p, origin: site.url, say: () => {}, deadline: Date.now() + 60_000, orders: "off", siteScripts: () => [], siteJson: () => [], state: {}, signedIn: false });
    assert.equal(r.findings.length, 0);
    assert.ok(r.results.length === prof.journey.length && r.results.every((x) => x.result === "skipped" && /not signed in/.test(x.details[0])), JSON.stringify(r.results));
  } finally { await p.close(); }
});

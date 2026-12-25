import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { controlKey, normalizeRoute, promptTag, SiteCoverageGraph } from "@qa/core/coverage-graph.ts";
import { exploreGraph } from "@qa/runner/explore/crawl.ts";
import { toMarkdown } from "@qa/runner/explore/graph.ts";

/** The State & Navigation Coverage Graph: two-level dedupe, statuses, audits once, stats, and the engines sharing it. */
test("routes: ids, query values and tracking parameters do not make new routes; a meaningful ref stays", () => {
  assert.equal(normalizeRoute("https://shop.test/product/101?utm_source=x&gclid=1"), "https://shop.test/product/:id");
  assert.equal(normalizeRoute("https://shop.test/product/205?color=red#reviews"), "https://shop.test/product/:id?color");
  assert.equal(normalizeRoute("https://shop.test/invite?ref=abc"), "https://shop.test/invite?ref");
});

test("control keys: a link by its destination route, header/footer controls site-wide, others per route", () => {
  const page = "https://shop.test/product/7";
  assert.deepEqual(controlKey({ role: "link", name: "Mug", href: "https://shop.test/product/12?utm_medium=a" }, page), { key: "link:/product/:id", global: true, offSite: false });
  assert.equal(controlKey({ role: "link", name: "Insta", href: "https://instagram.com/shop" }, page).offSite, true);
  assert.deepEqual(controlKey({ role: "button", name: "Cart (3)", region: "header" }, page), { key: "nav:button|cart (#)", global: true, offSite: false });
  assert.deepEqual(controlKey({ role: "button", name: "Add to cart" }, page), { key: "/product/:id|button|add to cart", global: false, offSite: false });
});

test("the graph: site-wide controls tested once for every page; failures stick; ignored ones do not count; audits once; termination", () => {
  const g = new SiteCoverageGraph();
  const header = { key: "nav:link|about", label: "link: About", global: true };
  g.registerState("s1", "/", [header, { key: "/|button|subscribe", label: "button: Subscribe", global: false }, { key: "/|button|delete account", label: "button: Delete account", global: false, ignore: "irreversible" }]);
  g.markTested(header.key, { by: "explorer", leadsTo: "s2", stateHash: "s1" });
  // Page two shows the same header: its About is already VISITED when the page is registered.
  const n2 = g.registerState("s2", "/about", [header, { key: "/about|button|contact us", label: "button: Contact us", global: false }]);
  assert.equal(n2.edges.get(header.key)!.status, "VISITED"); assert.equal(n2.edges.get(header.key)!.by, "explorer");
  g.markTested("/about|button|contact us", { by: "agent", failed: true, stateHash: "s2" });
  g.markTested("/about|button|contact us", { by: "explorer", stateHash: "s2" });
  assert.equal(g.statusOf("/about|button|contact us"), "FAILED", "a failure is not hidden by a later success");
  assert.equal(g.isComplete("s2"), true); assert.equal(g.nextUnvisited()?.stateHash, "s1");
  const s = g.stats();
  assert.deepEqual([s.uniqueStates, s.elementsFound, s.elementsTested, s.failed, s.ignored, s.unvisited, s.percent, s.globalTestedOnce], [2, 4, 2, 1, 1, 1, 67, 1]);
  assert.deepEqual(s.byEngine, { explorer: 1, agent: 1 });
  assert.equal(g.claimAudit("s1", "axe"), true); assert.equal(g.claimAudit("s1", "axe"), false, "an audit runs once per state");
  g.auditRoute("/about", "lighthouse"); assert.equal(g.nodes.get("s2")!.audits.lighthouse, "done");
  assert.match(promptTag(g.statusOf(header.key), g.testedBy(header.key)), /ALREADY TESTED by the explorer/);
  assert.match(promptTag(g.statusOf("/|button|subscribe")), /UNTESTED: priority/);
  assert.match(promptTag(g.statusOf("/|button|delete account")), /NOT TO BE USED/);
});

let browser: Browser, server: http.Server, origin = "";
before(async () => {
  browser = await chromium.launch();
  server = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    const nav = `<header><a href="/">Home</a> <a href="/about">About</a> <a href="/faq">FAQ</a></header>`;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html lang="en"><body>${nav}<main><h1>${p}</h1><div id="slot"><button onclick="document.getElementById('slot').innerHTML='<form onsubmit=&quot;return false&quot;><label>Your email <input type=email name=email></label> <button>Join the list</button></form>'">Show newsletter form</button></div></main></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser?.close(); server?.close(); });

test("the explorer shares the graph: a link another engine tested is not clicked again; the rest is tested once; stats in the graph", async () => {
  const cov = new SiteCoverageGraph();
  cov.markTested(controlKey({ href: `${origin}/faq`, name: "FAQ" }, `${origin}/`).key, { by: "agent" }); // the AI agent opened FAQ earlier
  const page = await browser.newPage();
  try {
    const g = await exploreGraph(page, `${origin}/`, { coverage: cov, classifier: false, data: false, logoutAtEnd: false, maxSteps: 40, auditNewStates: true });
    const faq = g.states.flatMap((s) => s.elements).filter((e) => e.name === "FAQ");
    assert.ok(faq.length && faq.every((e) => e.status === "covered" && /tested by the agent/.test(e.reason ?? "")), JSON.stringify(faq));
    assert.ok(!g.edges.some((e) => e.elementName === "FAQ"), "never clicked by the explorer");
    const about = g.states.flatMap((s) => s.elements).filter((e) => e.name === "About" && e.status === "acted");
    assert.equal(about.length, 1, "the header link is acted on once, in one state"); assert.ok(about[0].leadsTo && about[0].visits === 1 && about[0].result === "ok");
    const st = g.coverageGraph!.stats;
    assert.equal(st.unvisited, 2, "only the two email fields, which wait for form data (data is off in this test)"); assert.equal(st.byEngine.agent, 1); assert.ok(st.byEngine.explorer >= 3);
    assert.ok(g.states.some((s) => s.audits?.axe === "state"), "the opened details panel got its own axe-core pass");
    assert.match(toMarkdown(g), /\*\*UI coverage \(State & Navigation graph\):\*\* \d+% of \d+ distinct control/);
  } finally { await page.close(); }
});

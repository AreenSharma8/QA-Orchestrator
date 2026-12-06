import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { observePage } from "@qa/runner/explore/observe.ts";
import { enumerate, type Interactable } from "@qa/runner/explore/enumerate.ts";
import { fingerprint, normUrl, structureOf } from "@qa/runner/explore/fingerprint.ts";
import { exploreGraph } from "@qa/runner/explore/crawl.ts";
import { coverage, toMarkdown, toMermaid, type ExploreGraph } from "@qa/runner/explore/graph.ts";

/**
 * Explore step 2: the state graph. The whole fixture site is explored once (no model, no live website): every control
 * is acted on once, guardrails hold, states are deduplicated by fingerprint, outcomes are recorded on the edges.
 */
let site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser, g: ExploreGraph;
before(async () => {
  site = await startExploreSite();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  g = await exploreGraph(page, `${site.url}/`, { classifier: false, data: false, logoutAtEnd: false, maxVariantsPerPage: 10 }); // no model, no form data, no logout at the end, every variant of a page: this file is about the graph
  await page.close();
});
after(async () => { await browser?.close(); site?.close(); });
const path_ = (u: string) => { const x = new URL(u); return `${x.pathname}${x.search}`; };
const edgesNamed = (n: string) => g.edges.filter((e) => e.elementName === n);

test("fingerprint: URL ids, query values and numbers in names do not make new states; menu contents do not either", () => {
  assert.equal(normUrl("https://s.test/product/64b7f0c2a1e4d93b7c0a1f22?ref=home&q=shoe#top"), "https://s.test/product/:id?q&ref");
  assert.equal(normUrl("https://s.test/orders/1234"), normUrl("https://s.test/orders/99"));
  const el = (role: string, name: string, extra: Partial<Interactable> = {}) => ({ id: name, frame: "", tag: "a", role, name, position: { x: 0, y: 0, width: 1, height: 1 }, snippet: "<a>", visible: true, inViewport: true, disabled: false, attrs: {}, source: ["dom"], signature: name, ...extra }) as Interactable;
  const a = fingerprint({ url: "https://s.test/cart?x=1", elements: [el("button", "Cart (2)"), el("link", "Home", { href: "https://s.test/" })] });
  const b = fingerprint({ url: "https://s.test/cart?x=7", elements: [el("link", "Home", { href: "https://s.test/" }), el("button", "Cart (3)"), el("link", "Settings", { revealedBy: { id: "k", how: "click" } })] });
  assert.equal(a.id, b.id, "same state: counts masked, order ignored, revealed menu items ignored");
  const c = fingerprint({ url: "https://s.test/cart", elements: [el("button", "Cart (2)"), el("link", "Home", { href: "https://s.test/" }), el("button", "Checkout")] });
  assert.notEqual(a.id, c.id, "a new control is a new state");
  assert.deepEqual(structureOf([el("button", "Cart (2)")]), ["button|cart (#)|"]);
});

test("fingerprint: the quick listing (menus not opened) and the full one give the same state", async () => {
  const p = await browser.newPage(); await p.goto(`${site.url}/`); await observePage(p);
  const full = fingerprint(await enumerate(p)), quick = fingerprint(await enumerate(p, { expand: false }));
  assert.equal(quick.id, full.id); await p.close();
});

test("explore: every control is acted on once; nothing is left untried; the run ends by itself", () => {
  const c = coverage(g);
  assert.equal(g.stoppedBecause, "done");
  assert.deepEqual([c.untried, c.skipped], [0, 0], "nothing untried or skipped");
  assert.equal(c.acted + c.blocked + c.needsData, c.controls);
  assert.equal(c.needsData, 7, "with form filling off, text fields wait: search, login email+password, forgot email, signup name+email+password");
  assert.ok(c.percent > 80, `coverage ${c.percent}%`);
  // hidden kinds were acted on: hover-menu item, 3-dot menu item, tab, accordion, lazy content, shadow DOM, iframe, <select>
  for (const n of ["About us", "Report a problem", "Details", "Shipping questions", "Read the blog", "Subscribe", "Rate this page", "Start chat", "Full specifications"]) assert.ok(edgesNamed(n).length >= 1, `acted on "${n}"`);
  assert.equal(g.edges.filter((e) => e.action === "select").length, 1, "the sort <select> was changed");
  assert.equal(g.edges.filter((e) => e.elementName === "Add to cart").length, 2, "both Add to cart buttons");
});

test("explore: site-wide controls are tried once for the whole site, not once per page", () => {
  for (const n of ["Shop", "Login", "Terms", "Privacy", "More options", "Report a problem", "Settings"]) assert.equal(edgesNamed(n).length, 1, `"${n}" clicked once (got ${edgesNamed(n).length})`);
  const onAbout = g.states.find((s) => path_(s.url) === "/about")!;
  assert.ok(onAbout.elements.filter((e) => e.region === "header").every((e) => e.status === "covered" || e.status === "acted"), "the header on /about counts as already covered");
});

test("explore: guardrails - logout, delete account, external and mailto links are blocked with reasons, and never requested", () => {
  const blocked = g.states.flatMap((s) => s.elements.filter((e) => e.status === "blocked").map((e) => `${e.name}: ${e.reason}`));
  for (const [n, why] of [["Log out", /logging out/], ["Delete account", /irreversible/], ["Partner site", /leaves the site/], ["Email us", /outside the browser/]] as const) assert.ok(blocked.some((b) => b.startsWith(n) && why.test(b)), `${n} blocked (${blocked.join("; ")})`);
  for (const n of ["Log out", "Delete account", "Partner site", "Email us"]) assert.equal(edgesNamed(n).length, 0);
  assert.equal(site.hits.get("/logout"), undefined, "the logout URL was never requested");
  assert.equal(site.hits.get("/deleted"), undefined, "the delete URL was never requested");
});

test("explore: states are deduplicated by fingerprint; in-page states (tab, accordion, menu) are their own nodes", () => {
  assert.equal(new Set(g.states.map((s) => s.id)).size, g.states.length);
  const pages = g.states.map((s) => path_(s.url));
  for (const p of ["/", "/shop", "/login", "/signup", "/forgot", "/settings", "/help", "/broken", "/about"]) assert.equal(pages.filter((x) => x === p).length >= 1, true, p);
  // pages outside "/" appear once each, however many routes led there
  for (const p of ["/shop", "/login", "/about", "/terms"]) assert.equal(pages.filter((x) => x === p).length, 1, `${p} is one state`);
  const inPage = g.states.filter((s) => s.parent && g.states.find((x) => x.id === s.parent!.state)!.normUrl === s.normUrl);
  const openedBy = inPage.map((s) => g.states.find((x) => x.id === s.parent!.state)!.elements.find((e) => e.id === s.parent!.element)!.name).sort();
  for (const n of ["Details", "More options", "Shipping questions"]) assert.ok(openedBy.includes(n), `an in-page state opened by "${n}" (${openedBy.join(", ")})`);
  // depth is the shortest distance: a page linked from the home page's header is one step away
  for (const p of ["/about", "/settings", "/help", "/shop"]) assert.equal(g.states.find((s) => path_(s.url) === p)!.depth, 1, p);
  assert.equal(g.states.find((s) => path_(s.url) === "/forgot-sent?email=")!.depth, 3, "home -> login -> forgot -> sent");
});

test("explore: outcomes on the edges - dialogs, new tabs, HTTP errors, script errors, navigation", () => {
  const one = (n: string) => { const e = edgesNamed(n); assert.equal(e.length, 1, n); return e[0].outcome!; };
  assert.match(one("Clear history").dialog ?? "", /confirm: Clear all history/);
  assert.equal(new URL(one("Terms in a new tab").newTab!).pathname, "/terms");
  assert.ok(one("Status page").httpErrors.some((h) => h.status === 500));
  assert.ok(one("Run diagnostics").consoleErrors.some((m) => /boom/.test(m)));
  const browse = one("Browse the shop"); assert.ok(browse.navigated && browse.newState && new URL(browse.urlAfter).pathname === "/shop", "a <div onclick> that navigates");
  const promo = one("Show promo"); assert.ok(promo.sameState && !promo.navigated, "a control that changes nothing structural loops back to its state");
  assert.ok(g.edges.every((e) => g.states.some((s) => s.id === e.from) && g.states.some((s) => s.id === e.to)), "every edge joins known states");
});

test("explore: budgets stop the run; what is left is reported as skipped with the reason", async () => {
  const p = await browser.newPage();
  const small = await exploreGraph(p, `${site.url}/`, { maxSteps: 3, classifier: false, data: false, logoutAtEnd: false });
  await p.close();
  assert.equal(small.stoppedBecause, "steps");
  assert.equal(small.edges.length, 3);
  const left = small.states.flatMap((s) => s.elements).filter((e) => e.status === "skipped");
  assert.ok(left.length > 10 && left.every((e) => /budget ran out|depth/.test(e.reason ?? "")));
});

test("report: Mermaid graph coloured by coverage, and a readable summary", () => {
  const m = toMermaid(g);
  assert.match(m, /^flowchart LR/);
  assert.equal((m.match(/^\s+S\d+\["/gm) ?? []).length, g.states.length, "one node per state");
  assert.match(m, /S0 -->\|"Browse the shop"\| S\d+/);
  assert.match(m, /classDef full/);
  assert.match(m, /\/ after #quot;Details#quot;/);
  const md = toMarkdown(g);
  assert.match(md, /\*\*Coverage:\*\* \d+(\.\d)?%/);
  assert.match(md, /```mermaid/);
  assert.match(md, /Log out \| — \| blocked: logging out/, "no model in this file, so the Intent column is empty");
  assert.match(md, /HTTP 500/);
});

test("qa explore: writes graph.json and graph.md; localhost needs --allow-private", { timeout: 180_000 }, async () => {
  const out = fs.mkdtempSync(path.join(process.env.TEMP ?? "/tmp", "qa-explore-"));
  const r = await promisify(execFile)(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "explore", `${site.url}/login`, "--authorized-by", "test", "--allow-private", "--out", out, "--max-steps", "4", "--no-ai", "--no-logout", "--no-learn"], { encoding: "utf8", timeout: 170_000 });
  assert.match(r.stdout, /state\(s\), 4 action\(s\), coverage/);
  const j = JSON.parse(fs.readFileSync(path.join(out, "graph.json"), "utf8")) as ExploreGraph;
  assert.equal(j.edges.length, 4); assert.equal(j.stoppedBecause, "steps");
  assert.match(fs.readFileSync(path.join(out, "graph.md"), "utf8"), /flowchart LR/);
  fs.rmSync(out, { recursive: true, force: true });
  await assert.rejects(promisify(execFile)(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "explore", `${site.url}/`, "--authorized-by", "test", "--no-ai"], { encoding: "utf8" }), /private|not allowed|scope/i);
});

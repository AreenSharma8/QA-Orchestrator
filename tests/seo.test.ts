import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, request, type APIRequestContext, type Browser } from "playwright";
import { SEO_RULES } from "@qa/core/seo-rules.ts";
import { coveredBy, emptyCoverage, groupRun, triage } from "@qa/core/triage.ts";
import { parseHead, parseRobots, robotsAllows, seoAudit, seoFindings, type SeoResult } from "@qa/runner/seo.ts";
import { httpFindingFor } from "@qa/runner/lane-http.ts";

/**
 * Production-grade rules: each must fire on a real defect and must NOT fire on the cases production tools accept
 * (Lighthouse SEO audits, Google Search Central, RFC 9309). A false positive is as wrong as a missed defect.
 */

// ---------------- robots.txt (RFC 9309) ----------------
test("robots.txt: groups, longest match, Allow wins a tie, * and $, Googlebot's own group, invalid lines", () => {
  const r = parseRobots([
    "# comment", "User-agent: *", "Disallow: /private", "Allow: /private/press", "Disallow: /*.pdf$", "Disallow: /tmp*", "Allow: /page", "Disallow: /page", "",
    "User-agent: googlebot-news", "User-agent: otherbot", "Disallow: /news-only", "",
    "Sitemap: https://x.test/sitemap.xml", "Sitemap: /relative.xml", "Crawl-delay: 5", "Noidex: /typo", "Disallow /no-colon",
  ].join("\n"));
  assert.equal(r.groups.length, 2); assert.deepEqual(r.groups[1].agents, ["googlebot-news", "otherbot"], "consecutive User-agent lines share one group");
  const ok = (p: string) => robotsAllows(r, p).allowed;
  assert.equal(ok("/private/x"), false); assert.equal(ok("/private/press/kit"), true, "the longer Allow wins");
  assert.equal(ok("/file.pdf"), false); assert.equal(ok("/file.pdf?x=1"), true, "$ anchors the end");
  assert.equal(ok("/tmpfiles"), false); assert.equal(ok("/page"), true, "Allow wins a tie of equal length");
  assert.equal(ok("/news-only"), true, "Googlebot uses the * group when it has none of its own");
  assert.equal(robotsAllows(r, "/news-only", "otherbot").allowed, false);
  assert.equal(r.invalid.length, 3, r.invalid.join(" | "));
  assert.ok(r.invalid.some((x) => /absolute URL/.test(x)) && r.invalid.some((x) => /unknown directive/.test(x)) && r.invalid.some((x) => /not a directive/.test(x)));
  const g = parseRobots("User-agent: Googlebot\nAllow: /\nUser-agent: *\nDisallow: /");
  assert.equal(robotsAllows(g, "/a").allowed, true, "Googlebot's own group replaces *"); assert.equal(robotsAllows(g, "/a", "*").allowed, false);
  assert.equal(robotsAllows(parseRobots("User-agent: *\nDisallow:"), "/x").allowed, true, "an empty Disallow allows everything");
  assert.equal(robotsAllows(parseRobots("User-agent: *\nDisallow: /a$b"), "/a$b").allowed, false, "a $ inside the path is literal");
});

// ---------------- the head of a page ----------------
test("page HTML: what is read, and what is ignored (comments, templates, scripts)", () => {
  const h = parseHead(`<!doctype html><html><head><!-- <title>old</title> --><title> Shop &amp; more </title>
    <meta name="viewport" content="width=device-width"><meta name="googlebot" content="noindex">
    <link rel="alternate" hreflang="en-GB" href="https://x.test/en"><link rel="alternate" hreflang="english" href="/en">
    <script type="application/ld+json">{"@type":"Organization"}</script><script type="application/ld+json">{bad json</script></head>
    <body><template><h1>not real</h1></template><h1>One</h1><h1>Two</h1><a href="javascript:go()">x</a><a href="javascript:void(0)">ok</a><span><a onclick="go()">y</a></span><a name="top"></a></body></html>`);
  assert.equal(h.title, "Shop & more"); assert.equal(h.viewport, true); assert.equal(h.noindex, true, "googlebot meta counts");
  assert.equal(h.h1, 2, "headings in <template> are not counted");
  assert.deepEqual(h.jsonLd.map((j) => j.ok), [true, false]);
  assert.equal(h.badLinks.length, 2, "javascript:go() and an onclick anchor; javascript:void(0) and a named anchor are fine");
  assert.equal(h.hreflang.length, 2);
});

// ---------------- the audit against a local site ----------------
let server: http.Server, base = "", req: APIRequestContext, browser: Browser, robotsMode: "ok" | "5xx" | "404" | "all" = "ok";
const page = (head: string, body = "<h1>Page</h1><p>" + "Real content for search engines and people. ".repeat(8) + "</p>") =>
  `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${head}</head><body>${body}</body></html>`;
const good = (t: string, path: string) => `<title>${t}</title><meta name="description" content="About ${t}"><link rel="canonical" href="${base}${path}">`;
before(async () => {
  server = http.createServer((r, res) => {
    const u = r.url ?? "/", html = (b: string, h: Record<string, string> = {}) => { res.writeHead(200, { "content-type": "text/html", ...h }); res.end(b); };
    if (u === "/robots.txt") {
      if (robotsMode === "5xx") { res.writeHead(503); res.end(); return; }
      if (robotsMode === "404") { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(robotsMode === "all" ? "User-agent: *\nDisallow: /\n" : `User-agent: *\nDisallow: /internal\nSitemap: ${base}/sitemap-index.xml\n`); return;
    }
    if (u === "/sitemap-index.xml") { res.writeHead(200, { "content-type": "application/xml" }); res.end(`<sitemapindex><sitemap><loc>${base}/sitemap-1.xml</loc></sitemap></sitemapindex>`); return; }
    if (u === "/sitemap-1.xml") { res.writeHead(200, { "content-type": "application/xml" }); res.end(`<urlset><url><loc>${base}/</loc></url><url><loc>${base}/about</loc></url><url><loc>${base}/gone</loc></url><url><loc>https://other.test/x</loc></url></urlset>`); return; }
    if (u === "/") return html(page(good("Shop home page", "/")));
    if (u === "/about") return html(page(`<title>About the shop team</title><meta name="description" content="About Shop home page"><link rel="canonical" href="/about">`, "<h1>A</h1><h1>B</h1><p>" + "x ".repeat(150) + "</p>"));
    if (u === "/copy") return html(page(`<title>Shop home page</title><meta name="description" content="About Shop home page"><link rel="canonical" href="${base}/">`));
    if (u === "/login") return html(page(`${good("Sign in to the shop", "/login")}<meta name="robots" content="noindex">`));
    if (u === "/promo") return html(page(good("Summer promotion page", "/promo")), { "x-robots-tag": "noindex, nofollow" });
    if (u === "/internal") return html(page(good("Internal tools page", "/internal")));
    if (u === "/old") return html(page(`<title>Old page of the shop</title><meta name="description" content="Old"><link rel="canonical" href="https://elsewhere.test/old">`).replace(/<meta name="viewport"[^>]*>/, ""));
    if (u === "/intl") return html(page(`${good("International shop page", "/intl")}<link rel="alternate" hreflang="en_US" href="${base}/en"><script type="application/ld+json">{"a":1,}</script>`, `<h1>I</h1><a href="javascript:openMenu()">Menu</a><p>${"y ".repeat(150)}</p>`));
    // Built by JavaScript: the server HTML has no title or description; the script adds them.
    if (u === "/app") return html(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"></head><body><div id="root"></div><script>document.title="Shop app dashboard";const m=document.createElement("meta");m.name="description";m.content="The app";document.head.appendChild(m);const c=document.createElement("link");c.rel="canonical";c.href=location.href;document.head.appendChild(c);document.getElementById("root").innerHTML="<h1>App</h1>";</script></body></html>`);
    if (u === "/blank-app") return html(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"></head><body><div id="root"></div><script>1</script></body></html>`);
    res.writeHead(404, { "content-type": "text/html" }); res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  req = await request.newContext(); browser = await chromium.launch();
});
after(async () => { await req?.dispose(); await browser?.close(); server?.close(); });

const PATHS = ["/", "/about", "/copy", "/login", "/promo", "/internal", "/old", "/intl", "/app", "/blank-app", "/missing"];
const audit = async () => {
  const p = await browser.newPage();
  try { return await seoAudit(req, base, PATHS, { render: async (u) => { await p.goto(u); return p.content(); } }); } finally { await p.close(); }
};
const keys = (r: SeoResult) => seoFindings(r).map((f) => `${f.check} ${f.path}`).sort();

test("SEO audit: every rule fires where it should, and nowhere else; two audits give the same findings", async () => {
  robotsMode = "ok";
  const a = await audit(), b = await audit(), k = keys(a);
  assert.deepEqual(k, keys(b), "deterministic");
  const has = (x: string) => assert.ok(k.includes(x), `expected ${x} in:\n${k.join("\n")}`);
  const not = (re: RegExp) => assert.ok(!k.some((x) => re.test(x)), `unexpected ${re} in:\n${k.join("\n")}`);
  // Fires:
  has("title_duplicate /"); has("title_duplicate /copy");
  has("description_duplicate /about"); has("description_duplicate /copy");
  has("canonical_invalid /about");   // relative URL
  has("canonical_invalid /copy");    // points to the home page from another page
  has("canonical_invalid /old");     // another site
  has("viewport_missing /old");
  has("noindex /promo");             // X-Robots-Tag header
  has("noindex_private /login");     // intended on a sign-in page: a suggestion
  has("page_blocked /internal");
  has("hreflang_invalid /intl"); has("structured_data_invalid /intl"); has("links_not_crawlable /intl");
  has("title_js_only /app"); has("description_js_only /app");
  has("title_missing /blank-app");   // not even after rendering
  has("sitemap_broken /sitemap-1.xml");
  // Does not fire:
  not(/^title_missing \/app$/);      // rendered: Google sees the title
  not(/^(description_missing|canonical_missing) \/app$/);
  not(/^h1_missing \/(about|app)$/);  // two h1 on /about is fine; /app has one after rendering
  has("h1_missing /blank-app");       // a suggestion: nothing on the page even after rendering
  not(/\/missing$/);                  // a page that does not load is not judged (the HTTP rule reports it)
  not(/^(robots_|sitemap_missing|sitemap_invalid)/);
  not(/^noindex \/login$/);
  assert.equal(a.sitemap.url, `${base}/sitemap-1.xml`, "the sitemap index is followed"); assert.equal(a.sitemap.checked, 3, "other hosts are not fetched");
  assert.deepEqual(a.sitemap.broken, [{ url: "/gone", status: 404 }]);
  assert.ok(a.rendered >= 2 && a.rendered <= 4, `only pages missing something are rendered (${a.rendered})`);
  // Severities come from the one rule table.
  for (const f of seoFindings(a)) assert.equal(f.severity, SEO_RULES[f.check].severity);
});

test("SEO audit: robots.txt 404 is fine, 5xx stops crawling, Disallow: / blocks the site; a missing sitemap is a suggestion", async () => {
  robotsMode = "404"; let k = keys(await seoAudit(req, base, ["/"]));
  assert.ok(!k.some((x) => /^robots_/.test(x)), "no robots.txt = crawl everything (Google): not a defect");
  robotsMode = "5xx"; k = keys(await seoAudit(req, base, ["/"]));
  assert.ok(k.includes("robots_5xx /robots.txt"));
  assert.ok(k.includes("sitemap_missing /sitemap.xml") && SEO_RULES.sitemap_missing.severity === "INFO");
  robotsMode = "all"; k = keys(await seoAudit(req, base, ["/", "/about"]));
  assert.ok(k.includes("robots_disallow_all /robots.txt") && k.includes("page_blocked /") && k.includes("page_blocked /about"));
  robotsMode = "ok";
});

test("SEO triage: one defect per rule with its pages, severity from the rule table, suggestions never counted, resolved only where re-checked", async () => {
  const a = await audit();
  const defects = seoFindings(a).map((f, i) => ({ id: `D${i + 1}`, kind: "check_failed" as const, title: `SEO: ${f.label} on ${f.path}`, detail: f.detail, url: `${base}${f.path}`, at: "", verification: "confirmed" as const, origin: { playbook: "seo", check: f.check, element: f.path } }));
  const g = groupRun(defects.map((d) => triage(d, { host: "127.0.0.1" })));
  assert.equal(new Set(g.map((x) => x.check)).size, g.length, "one defect per rule");
  const canon = g.find((x) => x.check === "canonical_invalid")!;
  assert.deepEqual(canon.pages.sort(), ["/about", "/copy", "/old"]); assert.equal(canon.severity, "LOW"); assert.equal(canon.title, "SEO: Canonical URL is invalid");
  assert.equal(g.find((x) => x.check === "noindex_private")!.severity, "INFO");
  assert.equal(g.find((x) => x.check === "title_js_only")!.severity, "INFO");
  const ref = { category: canon.category, check: canon.check, element: canon.element, route: canon.route, pages: canon.pages };
  const cov = emptyCoverage();
  assert.equal(coveredBy(ref, cov), false);
  cov.seo = new Set(a.checks); cov.seoPages = new Set(["/contact"]); assert.equal(coveredBy(ref, cov), false, "not on these pages");
  cov.seoPages.add("/old"); assert.equal(coveredBy(ref, cov), true);
});

// ---------------- the HTTP rule (main window and walk-through tabs alike) ----------------
test("HTTP rule: what becomes a finding, and what production tools treat as normal", () => {
  const f = (e: Partial<Parameters<typeof httpFindingFor>[0]>) => httpFindingFor({ method: "GET", path: "/x", status: 0, type: "fetch", hasResponse: true, ...e })?.kind;
  assert.equal(f({ status: 500, type: "image" }), "http_5xx", "a 5xx on anything");
  assert.equal(f({ status: 503, type: "document" }), "http_5xx");
  assert.equal(f({ status: 404, type: "document" }), "http_4xx");
  assert.equal(f({ status: 404, type: "document", guessed404: true }), undefined, "a URL the run guessed itself");
  assert.equal(f({ status: 422, type: "xhr", method: "POST" }), "http_4xx");
  assert.equal(f({ status: 401, type: "fetch" }), undefined, "401 for a data call is the normal answer to a signed-out caller");
  assert.equal(f({ status: 401, type: "document" }), "http_4xx", "a page that refuses is reported");
  assert.equal(f({ status: 404, type: "image" }), undefined, "assets: reported by the page and console checks");
  assert.equal(f({ status: 0, hasResponse: false, failure: "net::ERR_CONNECTION_REFUSED" }), "request_failed");
  for (const failure of ["net::ERR_ABORTED", "net::ERR_BLOCKED_BY_CLIENT", "NS_BINDING_ABORTED"]) assert.equal(f({ status: 0, hasResponse: false, failure }), undefined, failure);
  for (const type of ["ping", "media", "websocket", "eventsource"]) assert.equal(f({ status: 0, hasResponse: false, failure: "net::ERR_FAILED", type }), undefined, type);
  assert.equal(f({ status: 200 }), undefined); assert.equal(f({ status: 304, type: "document" }), undefined);
});

test("triage: an API error found after a click joins its HTTP defect when the method is known; console echoes are informational", () => {
  const net = new Map([[3, { url: "https://shop.test/api/cart", method: "POST" }]]);
  const ctx = { host: "shop.test", request: (id: number) => net.get(id) };
  const g = groupRun([
    triage({ id: "D1", kind: "http_5xx", title: "HTTP 500 from POST /api/cart", detail: "", url: "https://shop.test/product/1", at: "", requestId: 3 }, ctx),
    triage({ id: "D2", kind: "check_failed", title: 'Explore: core/no_http_error failed on "Add to cart"', detail: "x\nGot: HTTP 500 https://shop.test/api/cart\nVerification: Confirmed — clicked \"Add to cart\" again in a fresh browser: POST /api/cart → 500", url: "https://shop.test/product/7", at: "", verification: "confirmed", origin: { playbook: "core", check: "no_http_error" } }, ctx),
    triage({ id: "D3", kind: "console_error", title: "Console error: Failed to load resource: net::ERR_CONNECTION_REFUSED", detail: "Failed to load resource: net::ERR_CONNECTION_REFUSED", url: "https://shop.test/", at: "" }, ctx),
    triage({ id: "D4", kind: "console_error", title: "Console error: Access to fetch at 'https://api.shop.test/x' has been blocked by CORS policy", detail: "Access to fetch at 'https://api.shop.test/x' has been blocked by CORS policy", url: "https://shop.test/", at: "" }, ctx),
  ]);
  const cart = g.find((x) => x.defectIds.includes("D1"))!;
  assert.deepEqual(cart.defectIds.sort(), ["D1", "D2"], "same method, host and path: one defect"); assert.equal(cart.confidence, "confirmed"); assert.equal(cart.severity, "CRITICAL", "a core cart call");
  assert.equal(g.find((x) => x.defectIds.includes("D3"))!.severity, "INFO");
  assert.equal(g.find((x) => x.defectIds.includes("D4"))!.severity, "LOW", "a real console error (CORS) stays a defect");
});

test("console echoes: identity does not depend on which page logged them first (parallel tabs race)", () => {
  const echo = (id: string, url: string) => triage({ id, kind: "console_error", title: "Console error: Failed to load resource: the server responded with a status of 500 (Internal Server Error)", detail: "Failed to load resource: the server responded with a status of 500 (Internal Server Error)", url, at: "" }, { host: "shop.test" });
  assert.equal(echo("D1", "https://shop.test/status").fingerprint, echo("D9", "https://shop.test/flaky").fingerprint);
  assert.equal(echo("D1", "https://shop.test/status").title, "Console: resources answered 500");
});

// ---------------- security findings ----------------
test("security traffic rule: only the site's own responses; a real stack trace counts, package data that mentions 'stack' does not", async () => {
  const { trafficChecks } = await import("@qa/runner/websec.ts");
  const n = (url: string, status: number, body: string) => ({ id: 1, method: "GET", url, status, type: "fetch", ms: 1, startedAt: "", mime: "application/json", responseBody: body }) as never;
  const titles = (net: never[]) => trafficChecks("https://shop.test/", net, { tokenKeys: [] }).map((f) => f.title);
  assert.deepEqual(titles([n("https://registry.npmjs.org/pkg/latest", 200, '{"bugs":{"url":"x"},"stack":"node"}')]), [], "a third-party response is not the site's disclosure");
  assert.deepEqual(titles([n("https://shop.test/api/info", 200, '{"stack":"node, postgres"}')]), [], "a 'stack' field in a normal answer is data");
  assert.equal(titles([n("https://shop.test/api/cart", 500, '{"error":"x","stack":"Error: boom"}')]).length, 1, "a stack field in an error response");
  assert.equal(titles([n("https://api.shop.test/x", 200, "TypeError: x\n    at handler (/srv/app/server.js:42:13)")]).length, 1, "an unmistakable stack trace, on a subdomain of the site");
});

test("security findings join the registry: headers confirmed, traffic and ZAP need a second sighting; resolved only when that kind of check ran", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { candidatesOf, coverageOf } = await import("@qa/data/registry.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-sec-"));
  fs.writeFileSync(path.join(dir, "defects.json"), "[]");
  fs.writeFileSync(path.join(dir, "security.json"), JSON.stringify({ checked: [], zap: { ran: false }, findings: [
    { id: "S1", risk: "Medium", title: "Content Security Policy (CSP) header not set", where: ["/"], description: "d", solution: "s", source: "Header check" },
    { id: "S2", risk: "Low", title: "API reports failures with HTTP 200", where: ["GET /api/x"], description: "d", solution: "s", source: "Traffic check" },
  ] }));
  const c = candidatesOf(dir, "shop.test");
  const csp = c.find((x) => /CSP/.test(x.title))!, ok200 = c.find((x) => /HTTP 200/.test(x.title))!;
  assert.equal(csp.category, "security"); assert.equal(csp.severity, "MEDIUM"); assert.equal(csp.confidence, "confirmed");
  assert.equal(ok200.severity, "LOW"); assert.equal(ok200.confidence, "observed");
  const cov = coverageOf(dir);
  assert.equal(coveredBy({ category: "security", check: csp.check, element: "", route: "*", pages: ["/"] }, cov), true);
  assert.equal(coveredBy({ category: "security", check: "zap:x_frame_options", element: "", route: "*", pages: ["/"] }, cov), false, "ZAP did not run: its alerts are not resolved");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("SEO, expanded: Open Graph is a suggestion; redirect chains and loops; duplicate content by text", () => {
  const head = parseHead(`<html><head><title>Mugs and cups</title><meta property="og:title" content="Mugs"></head><body><p>${"Handmade mugs. ".repeat(20)}</p></body></html>`);
  assert.equal(head.ogTitle, true); assert.equal(head.ogImage, false); assert.ok(head.contentHash);
  const page = (path: string, x: object = {}) => ({ path, status: 200, title: `Title of ${path}`, description: `About ${path}`, canonical: [`https://shop.test${path}`], viewport: true, noindex: false, noindexHeader: false, h1: 1, hreflang: [], jsonLd: [], badLinks: [], clientRendered: false, ogTitle: true, ogImage: true, ...x });
  const r: SeoResult = { origin: "https://shop.test", robots: { status: 404, disallowAll: false, sitemaps: [], invalid: [] }, sitemap: { url: "https://shop.test/sitemap.xml", status: 200, urls: 1, valid: true, broken: [], checked: 0 }, rendered: 0, ms: 1, checks: [],
    pages: [page("/a", { contentHash: "h1" }), page("/b", { contentHash: "h1" }), page("/c", { redirects: ["/c2", "/c3"] }), page("/d", { redirects: ["/e", "/d"], redirectLoop: true }), page("/f", { ogImage: false })] };
  const f = seoFindings(r).map((x) => `${x.check} ${x.path}`).sort();
  assert.deepEqual(f, ["duplicate_content /a", "duplicate_content /b", "og_missing /f", "redirect_chain /c", "redirect_loop /d"]);
  assert.equal(SEO_RULES.og_missing.severity, "INFO", "a suggestion, never a defect");
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkLinks, collectOffsite, type OffsiteLink } from "@qa/runner/external-links.ts";
import { coveredBy, emptyCoverage, normalizeText, triage } from "@qa/core/triage.ts";
import type { Defect } from "@qa/core/events.ts";

/**
 * Off-site links: collected from the site map and the explorer graph, requested without clicking, never to a private
 * address, re-checked before a broken one becomes a defect, and grouped into one defect per broken target.
 */
type Answer = { status: number; location?: string; onlyGet?: boolean } | "ENOTFOUND" | "timeout";
function fakeFetch(routes: Record<string, Answer | Answer[]>) {
  const calls: { url: string; method: string }[] = [];
  const seen = new Map<string, number>();
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url), method = init?.method ?? "GET";
    calls.push({ url: u, method });
    const r = routes[u], n = (seen.get(u) ?? 0); if (method === "GET" || !Array.isArray(r)) seen.set(u, n + 1);
    const a = Array.isArray(r) ? r[Math.min(n, r.length - 1)] : r;
    if (!a) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    if (a === "ENOTFOUND") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    if (a === "timeout") { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
    if (a.onlyGet && method === "HEAD") return new Response(null, { status: 405 });
    return new Response(null, { status: a.status, headers: a.location ? { location: a.location } : {} });
  }) as typeof fetch;
  return { impl, calls };
}
const link = (url: string, pages = ["/"]): OffsiteLink => ({ url, text: url.slice(8, 30), pages });
const opts = (impl: typeof fetch) => ({ fetchImpl: impl, retryDelayMs: 0, resolvePrivate: async (h: string) => /internal|^10\./.test(h) });

test("results: ok, restricted, broken (twice), flaky, HEAD refused, redirects, private address, desktop app", async () => {
  const f = fakeFetch({
    "https://ok.test/": { status: 200 },
    "https://login.test/": { status: 403 },
    "https://gone.test/page": [{ status: 404 }, { status: 404 }],
    "https://flaky.test/": [{ status: 404 }, { status: 200 }],
    "https://headless.test/": { status: 200, onlyGet: true },
    "https://moved.test/": { status: 301, location: "https://ok.test/" },
    "https://sneaky.test/": { status: 302, location: "http://internal.corp/admin" },
    "https://down.test/": [{ status: 503 }, { status: 503 }],
    "https://slow.test/": "timeout",
    "https://nohost.test/": "ENOTFOUND",
  });
  const urls = ["https://ok.test/", "https://login.test/", "https://gone.test/page", "https://flaky.test/", "https://headless.test/", "https://moved.test/", "https://sneaky.test/", "https://down.test/", "https://slow.test/", "https://nohost.test/", "vscode://file/x", "http://10.0.0.5/"];
  const r = await checkLinks(urls.map((u) => link(u)), opts(f.impl));
  const by = Object.fromEntries(r.results.map((x) => [x.url, x]));
  assert.equal(by["https://ok.test/"].result, "ok");
  assert.equal(by["https://login.test/"].result, "restricted", "a sign-in wall is reachable, not broken");
  assert.equal(by["https://gone.test/page"].result, "broken"); assert.match(by["https://gone.test/page"].note, /re-checked/);
  assert.equal(by["https://flaky.test/"].result, "ok", "broken once then fine is never a defect");
  assert.equal(by["https://headless.test/"].result, "ok", "HEAD refused: asked again with GET");
  assert.equal(by["https://moved.test/"].result, "ok"); assert.equal(by["https://moved.test/"].finalUrl, "https://ok.test/");
  assert.equal(by["https://sneaky.test/"].result, "refused", "a redirect to a private address is not followed");
  assert.ok(!f.calls.some((c) => c.url.includes("internal.corp")), "the private address was never requested");
  assert.ok(!f.calls.some((c) => c.url.includes("10.0.0.5")));
  assert.equal(by["https://down.test/"].result, "inconclusive", "another site's 5xx is listed, not a defect");
  assert.equal(by["https://slow.test/"].result, "inconclusive");
  assert.equal(by["https://nohost.test/"].result, "broken", "a host that does not exist is broken");
  assert.equal(by["vscode://file/x"].result, "app");
  assert.equal(by["http://10.0.0.5/"].result, "refused");
  assert.match(r.note, /12 off-site link\(s\) checked: 2 broken/);
});

test("collects links from the site map and from menus in the explorer graph, without the site's own pages", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-links-"));
  fs.mkdirSync(path.join(dir, "explore"));
  fs.writeFileSync(path.join(dir, "explore", "site-map.json"), JSON.stringify({ pages: [
    { path: "/", links: [{ href: "https://github.com/acme/repo", text: "GitHub" }, { href: "https://www.shop.test/about", text: "About" }, { href: "mailto:a@shop.test", text: "Mail" }, { href: "https://github.com/acme/repo#readme", text: "Repo" }] },
    { path: "/docs", links: [{ href: "https://github.com/acme/repo", text: "GitHub" }] },
  ] }));
  fs.writeFileSync(path.join(dir, "explore", "graph.json"), JSON.stringify({ states: [{ url: "https://shop.test/docs", elements: [{ role: "link", name: "Open in ChatGPT", href: "https://chatgpt.com/?prompt=Read+docs", intent: "external_link" }] }] }));
  const l = collectOffsite(dir, "shop.test");
  assert.deepEqual(l.map((x) => x.url).sort(), ["https://chatgpt.com/?prompt=Read+docs", "https://github.com/acme/repo"]);
  assert.deepEqual(l.find((x) => x.url.startsWith("https://github"))!.pages, ["/", "/docs"], "one entry per URL with every page it is on");
  assert.deepEqual(l.find((x) => x.url.startsWith("https://chatgpt"))!.pages, ["/docs"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("one defect per broken target across pages; resolved when the link check answers for it again", () => {
  const d = (id: string, page: string): Defect => ({ id, kind: "check_failed", title: `Broken link to gone.test/page on ${page}`, url: `https://shop.test${page}`, at: "",
    detail: "Target: https://gone.test/page", verification: "confirmed", origin: { playbook: "link", check: "offsite_broken", element: "https://gone.test/page" } } as Defect);
  const a = triage(d("D1", "/"), { host: "shop.test" } as never), b = triage(d("D2", "/docs"), { host: "shop.test" } as never);
  assert.equal(a.fingerprint, b.fingerprint, "the same broken target on two pages is one defect");
  assert.equal(a.category, "functional"); assert.equal(a.title, "Broken link to gone.test/page");
  const cov = emptyCoverage(); cov.links = new Set([normalizeText("https://gone.test/page")]);
  assert.equal(coveredBy({ category: a.category, check: a.check, element: a.element, route: a.route, pages: ["/"] }, cov), true);
  assert.equal(coveredBy({ category: a.category, check: a.check, element: a.element, route: a.route, pages: ["/"] }, emptyCoverage()), false);
});

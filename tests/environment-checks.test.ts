import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { checkBackForward, checkLocale, judgeBackForward, pageLooksOk } from "@qa/runner/environment-checks.ts";

/**
 * Gap 9: other environments. Fixture: /a and /b are normal; /spa rewrites history on load so Back is broken; /fr logs a
 * console error only when the browser language is French; /nolang has no <html lang>.
 */
let browser: Browser, server: http.Server, origin = "";
before(async () => {
  browser = await chromium.launch();
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const lang = (req.headers["accept-language"] ?? "").toString();
    const html = (b: string, withLang = true) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(`<!doctype html><html${withLang ? ' lang="en"' : ""}><head><title>${u.pathname}</title></head><body><h1>${u.pathname}</h1><a href="/a">A</a><a href="/b">B</a>${b}</body></html>`); };
    switch (u.pathname) {
      case "/a": return html("<p>Page A content here, long enough to look real.</p>");
      case "/b": return html("<p>Page B content here, long enough to look real.</p>");
      // Breaks Back: on load it replaces the history entry so the browser cannot return here.
      case "/spa": return html(`<p>SPA page, content long enough.</p><script>history.replaceState({}, "", "/a")</script>`);
      case "/fr": return html(`<p>Localised page content, long enough.</p><script>if ((navigator.language||"").toLowerCase().startsWith("fr")) { console.error("locale crash: missing fr bundle"); }</script>`);
      case "/nolang": return html("<p>No language attribute on this page, content long enough.</p>", false);
      case "/llms.txt": case "/plain": res.writeHead(200, { "content-type": "text/plain" }); return void res.end("# Shop\nA text file, long enough to look real.");
      default: res.writeHead(404); res.end("not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

test("judgeBackForward: a wrong or broken Back/Forward is reported, a correct trip is not", () => {
  const good = { from: "http://x/a", to: "http://x/b", afterBack: { url: "http://x/a", ok: true }, afterForward: { url: "http://x/b", ok: true } };
  assert.equal(judgeBackForward(good), undefined);
  assert.ok(judgeBackForward({ ...good, afterBack: { url: "http://x/wrong", ok: true } }));
  assert.ok(judgeBackForward({ ...good, afterForward: { url: "http://x/b", ok: false } }));
});

test("pageLooksOk: an error title or an empty body is not ok", () => {
  assert.equal(pageLooksOk(200, "Home", 500), true);
  assert.equal(pageLooksOk(500, "Home", 500), false);
  assert.equal(pageLooksOk(200, "404 Not Found", 500), false);
  assert.equal(pageLooksOk(200, "Home", 5), false);
});

test("back/forward: the SPA page that rewrites history is caught; a normal pair is not", async () => {
  const ctx = await browser.newContext();
  const normal = await checkBackForward(ctx, origin, ["/a", "/b"], { max: 1 });
  assert.equal(normal.length, 0, JSON.stringify(normal));
  const broken = await checkBackForward(ctx, origin, ["/spa", "/b"], { max: 1 });
  assert.ok(broken.some((p) => p.kind === "back_forward"), JSON.stringify(broken));
  await ctx.close();
});

test("locale: a page that errors only in French is caught; a page with no lang is flagged", async () => {
  const problems = await checkLocale(browser, origin, ["/fr", "/nolang"], { locale: "fr-FR", max: 5 });
  assert.ok(problems.some((p) => p.kind === "locale_error" && p.page === "/fr"), JSON.stringify(problems));
  assert.ok(problems.some((p) => p.kind === "missing_lang" && p.page === "/nolang"), JSON.stringify(problems));
  // A text file has no <html> of its own, whatever its address looks like.
  assert.deepEqual(await checkLocale(browser, origin, ["/llms.txt", "/plain"], { locale: "fr-FR" }), []);
  // A page fine in both languages (/a) produces nothing.
  const clean = await checkLocale(browser, origin, ["/a"], { locale: "fr-FR" });
  assert.equal(clean.length, 0, JSON.stringify(clean));
});

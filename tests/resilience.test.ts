import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { clickResilient, fillResilient, gotoResilient } from "@qa/runner/resilient.ts";
import { resolveElement, resolveFill } from "@qa/runner/agent.ts";

/**
 * One-off failures must not end a test: refused connections, hosts waking up (502/503), overlays over a button,
 * fields that ignore normal typing, and a model that names an element instead of numbering it.
 */
let browser: Browser, page: Page;
let server: http.Server, base = "", refusals = 0, sleepy = 0;
before(async () => {
  browser = await chromium.launch(); page = await browser.newPage();
  server = http.createServer((q, s) => {
    const html = (b: string) => { s.writeHead(200, { "content-type": "text/html" }); s.end(`<!doctype html><html><body>${b}</body></html>`); };
    if (q.url === "/flaky") { if (refusals-- > 0) { q.socket.destroy(); return; } return html("<h1>finally</h1>"); }   // drops the connection, then works
    if (q.url === "/waking") { if (sleepy-- > 0) { s.writeHead(503); s.end("waking up"); return; } return html("<h1>awake</h1>"); }
    if (q.url === "/overlay") return html(`<button id="b" onclick="document.title='clicked'">Buy</button><div style="position:fixed;inset:0;background:rgba(0,0,0,.01)"></div>`);
    if (q.url === "/stubborn") return html(`<input id="f" readonly onfocus="this.removeAttribute('readonly')" style="pointer-events:none"><span id="out"></span><script>f.addEventListener('input',()=>out.textContent=f.value)</script>`);
    return html("<h1>ok</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(async () => { await browser?.close(); server?.close(); });

test("opening a page: dropped connections are retried, a waking host (503) gets another try", { timeout: 60_000 }, async () => {
  refusals = 2;
  const a = await gotoResilient(page, `${base}/flaky`);
  assert.equal(a.error, undefined, a.notes.join(" | "));
  assert.equal(a.attempts, 3, "two dropped connections, then it opened");
  assert.equal(await page.textContent("h1"), "finally");
  sleepy = 1;
  const b = await gotoResilient(page, `${base}/waking`);
  assert.equal(b.response?.status(), 200);
  assert.ok(b.notes.some((n) => /HTTP 503 .*waking up/.test(n)));
});

test("opening a page: an unreachable site gives up after the retries with the reason (not a hang)", { timeout: 60_000 }, async () => {
  const closed = await new Promise<number>((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); });
  const t0 = Date.now();
  const r = await gotoResilient(page, `http://127.0.0.1:${closed}/`, { attempts: 2, timeout: 5000 });
  assert.match(r.error ?? "", /ERR_CONNECTION_REFUSED/);
  assert.ok(Date.now() - t0 < 30_000, "bounded time");
  assert.ok(r.notes.filter((n) => /retrying/.test(n)).length >= 1);
});

test("clicking through an overlay and typing into a stubborn field", { timeout: 60_000 }, async () => {
  await page.goto(`${base}/overlay`);
  const c = await clickResilient(page.locator("#b"), 2000);
  assert.ok(c.ok); assert.notEqual(c.how, "click", "the normal click was intercepted; a fallback did it");
  assert.equal(await page.title(), "clicked");
  await page.goto(`${base}/stubborn`);
  const f = await fillResilient(page.locator("#f"), "hello", { timeout: 2000 });
  assert.ok(f.ok, "a fallback typed it");
  assert.equal(await page.locator("#f").inputValue(), "hello");
  assert.equal(await page.textContent("#out"), "hello", "the page saw the input event");
});

test("the model names the element instead of numbering it: the one element it means is used, never a guess", () => {
  const obs = { elements: [
    { i: 1, desc: 'link "Home"' }, { i: 2, desc: 'button "Add to cart"' }, { i: 3, desc: 'link "Cart (0)"' }, { i: 4, desc: 'button "Sign in"' }, { i: 5, desc: 'button "Sign in with Google"' },
  ] } as never;
  const r = (a: object) => (resolveElement(a, obs) as { i: number } | undefined)?.i;
  assert.equal(r({ index: 2 }), 2);
  assert.equal(r({ index: "Add to cart" }), 2, "text in index");
  assert.equal(r({ index: 0, reason: 'click the "Add to cart" button' }), 2, "quoted in the reason");
  assert.equal(r({ index: 0, value: "add to cart" }), 2, "in value, any case");
  assert.equal(r({ index: 0, text: "Cart" }), 3, "a unique partial label");
  assert.equal(r({ index: 0, reason: 'press "Sign in"' }), 4, "the exact label wins over a longer one");
  assert.equal(r({ index: 0, text: "Sign" }), undefined, "two equally good matches: no guess");
  assert.equal(r({ index: 99 }), undefined);
});

test("fills: a placeholder with extra text around it is the placeholder; invented passwords stay refused", () => {
  const c = { credentials: { username: "u@example.com", password: "pw-secret-1" }, data: [{ name: "address.city", kind: "other" as const, value: "Pune" }] };
  assert.deepEqual(resolveFill("City: {{address.city}} ", "text", c), { value: "Pune" });
  assert.deepEqual(resolveFill("{{ password }}", "password", c), { value: "pw-secret-1" });
  assert.match((resolveFill("hunter2", "password", c) as { error: string }).error, /password fields take/);
  assert.match((resolveFill("{{a}} {{b}}", "text", c) as { error: string }).error, /one placeholder per field/);
  assert.deepEqual(resolveFill("x".repeat(120), "text", c), { value: "x".repeat(80) }, "too long is shortened, not refused");
});

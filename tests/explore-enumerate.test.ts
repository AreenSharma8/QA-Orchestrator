import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium, type Browser, type Page } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { observePage } from "@qa/runner/explore/observe.ts";
import { enumerate, type Enumeration } from "@qa/runner/explore/enumerate.ts";

/**
 * Explore step 1: observe (settle, clear overlays) and enumerate (every interactable, stable ids) on a local fixture
 * site whose controls are deliberately hard to find. No model and no live website are involved.
 */
let site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser, page: Page, home: Enumeration;
before(async () => {
  site = await startExploreSite();
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${site.url}/`);
  await observePage(page);
  home = await enumerate(page);
});
after(async () => { await browser?.close(); site?.close(); });
const byName = (e: Enumeration, name: string) => e.elements.filter((x) => x.name === name);
const one = (e: Enumeration, name: string) => { const m = byName(e, name); assert.equal(m.length, 1, `exactly one "${name}" (found ${m.length}): ${e.elements.map((x) => x.name).join(" | ")}`); return m[0]; };

test("observe: the newsletter modal is closed and the cookie banner is answered with the privacy-preserving choice", async () => {
  const p = await browser.newPage(); await p.goto(`${site.url}/`);
  const o = await observePage(p);
  assert.deepEqual(o.dismissed.map((d) => [d.kind, d.how]), [["modal", 'close: "Close"'], ["consent", 'reject: "Reject non-essential"']]);
  assert.equal(await p.evaluate(() => (window as unknown as { __rejected?: number }).__rejected), 1, "non-essential cookies were rejected, not accepted");
  assert.equal(await p.locator("#banner, #modal").count(), 0);
  await p.close();
});

test("enumerate: every kind of hidden or unusual control is found, with no list of names in the engine", () => {
  // plain links and buttons, a text link inside a paragraph, footer links
  for (const n of ["Home", "Shop", "Login", "terms of service", "Terms", "Privacy"]) assert.equal(one(home, n).role, "link");
  // a <div onclick> and a <span role=button> (no link, no button element)
  assert.deepEqual([one(home, "Browse the shop").tag, one(home, "Show promo").role], ["div", "button"]);
  // 3-dot overflow menu: opened by click, its three items listed and attributed to it
  const kebab = one(home, "More options");
  for (const n of ["Settings", "Report a problem"]) assert.deepEqual(one(home, n).revealedBy, { id: kebab.id, how: "click" });
  assert.equal(byName(home, "Help centre").filter((x) => x.revealedBy?.id === kebab.id).length, 1);
  // menu that opens on hover only
  const company = one(home, "Company");
  for (const n of ["About us", "Careers"]) assert.deepEqual(one(home, n).revealedBy, { id: company.id, how: "hover" });
  // inactive tab and closed accordion: their content is listed
  assert.equal(one(home, "Full specifications").revealedBy?.id, one(home, "Details").id);
  assert.equal(one(home, "Shipping policy").revealedBy?.id, one(home, "Shipping questions").id);
  // lazily loaded content (only exists after scrolling), a control inside shadow DOM, controls inside an iframe
  assert.ok(one(home, "Read the blog") && one(home, "Subscribe"));
  assert.equal(one(home, "Rate this page").role, "button");
  const chat = one(home, "Start chat");
  assert.match(chat.frame, /\/frame(#|$)/, "the frame is named by its URL path (and id)");
  assert.equal(byName(home, "Help centre").filter((x) => x.frame).length, 1, "the iframe's own Help centre link is listed separately");
  // overlays were dismissed before listing, so their buttons are not part of the page's controls
  assert.ok(!home.elements.some((x) => /Accept all|Reject non-essential/.test(x.name)));
  assert.equal(home.expanded.length, 4, `menus and panels opened: ${JSON.stringify(home.expanded)}`);
});

test("enumerate: each element carries a stable id, text, href, role, type, position and a short HTML snippet", () => {
  const ids = home.elements.map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  for (const x of home.elements) {
    assert.match(x.id, /^e[0-9a-f]{10}$/);
    assert.ok(x.role && x.tag && x.snippet.startsWith("<"), x.id);
    assert.ok(x.position.width > 0 && x.position.height > 0, `${x.name} has a size`);
    assert.ok(x.snippet.length <= 210);
  }
  const shop = one(home, "Shop");
  assert.equal(new URL(shop.href!).pathname, "/shop");
  assert.equal(shop.landmark, "header");
  const chat = one(home, "Start chat"), frameTop = 0;
  assert.ok(chat.position.y > frameTop && chat.position.y > one(home, "Shipping questions").position.y, "frame elements are placed in page coordinates");
});

test("enumerate: ids are the same after a reload, at another screen size and on a second pass", async () => {
  const p = await browser.newPage({ viewport: { width: 1024, height: 700 } });
  await p.goto(`${site.url}/`); await observePage(p);
  const again = await enumerate(p);
  assert.deepEqual(again.elements.map((x) => x.id).sort(), home.elements.map((x) => x.id).sort());
  const third = await enumerate(p);
  assert.deepEqual(third.elements.map((x) => x.id).sort(), home.elements.map((x) => x.id).sort());
  await p.close();
});

test("enumerate: the page is left as it was (menus closed, accordion closed, still on the same page)", async () => {
  assert.equal(new URL(page.url()).pathname, "/");
  assert.equal(await page.locator("#more").evaluate((m) => m.classList.contains("open")), false, "3-dot menu closed again");
  assert.equal(await page.locator("#kebab").getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("details").evaluate((d) => (d as HTMLDetailsElement).open), false, "accordion closed again");
});

test("login pages: the forgot-password text link and the sign-up link are found; the variant without sign-up has none", async () => {
  const p = await browser.newPage();
  await p.goto(`${site.url}/login`); await observePage(p);
  const login = await enumerate(p);
  assert.equal(new URL(one(login, "Forgot password?").href!).pathname, "/forgot");
  assert.equal(new URL(one(login, "Create one").href!).pathname, "/signup");
  assert.equal(one(login, "Log in").role, "button");
  assert.equal(one(login, "Email").role, "textbox");
  assert.equal(one(login, "Password").type, "password");
  await p.goto(`${site.url}/login-nosignup`); await observePage(p);
  const bare = await enumerate(p);
  assert.ok(byName(bare, "Forgot password?").length === 1);
  assert.ok(!bare.elements.some((x) => x.href && /\/signup$/.test(x.href)), "no path to sign-up on this page");
  await p.close();
});

test("qa enumerate: lists a page's interactables with ids and writes them as JSON", { timeout: 120_000 }, async () => {
  const out = `${process.env.TEMP ?? "/tmp"}/qa-enumerate-${process.pid}.json`;
  const r = await promisify(execFile)(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "enumerate", `${site.url}/login`, "--authorized-by", "test", "--allow-private", "--out", out], { encoding: "utf8", timeout: 100_000 });
  assert.match(r.stdout, /interactable\(s\) on http/);
  assert.match(r.stdout, /e[0-9a-f]{10} +link +"Forgot password\?" +\/forgot/);
  const { readFileSync, rmSync } = await import("node:fs");
  const json = JSON.parse(readFileSync(out, "utf8")) as Enumeration; rmSync(out);
  assert.ok(json.elements.some((x) => x.name === "Create one"));
  await assert.rejects(promisify(execFile)(process.execPath, ["--import", "tsx", "apps/cli/src/cli.ts", "enumerate", `${site.url}/login`, "--authorized-by", "test"], { encoding: "utf8" }), /private|not allowed|scope/i, "localhost needs --allow-private");
});

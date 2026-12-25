import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { reviewPage } from "@qa/runner/uireview.ts";

/** WCAG 2.2 SC 2.5.8 Target Size (Minimum): what fails, what passes, and the 44 px recommendation kept apart. */
let browser: Browser, dir = "";
before(async () => { browser = await chromium.launch(); dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-ui-")); fs.mkdirSync(path.join(dir, "shots")); });
after(async () => { await browser?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const review = async (body: string) => {
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await p.setContent(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"></head><body style="margin:20px">${body}</body></html>`);
  try { return await reviewPage(p, "t", dir, Math.floor(Math.random() * 1e6), [], { ai: false, deadline: Date.now() + 30_000 }); } finally { await p.close(); }
};
const check = (r: Awaited<ReturnType<typeof review>>, re: RegExp) => r.checks.find((c) => re.test(c.name));

test("tap targets: small and crowded fails; small but well spaced passes; inline links are exempt; 44 px is only a recommendation", async () => {
  const crowded = await review(`<button style="width:18px;height:18px;padding:0">a</button><button style="width:18px;height:18px;padding:0;margin-left:2px">b</button>`);
  assert.equal(check(crowded, /WCAG 2\.2/)?.status, "issue", JSON.stringify(crowded.checks));
  const spaced = await review(`<button style="width:18px;height:18px;padding:0">a</button><button style="width:18px;height:18px;padding:0;margin-left:60px">b</button>`);
  assert.equal(check(spaced, /WCAG 2\.2/)?.status, "ok", "the spacing exception: a 24 px circle around each touches nothing");
  assert.equal(check(spaced, /44×44/)?.status, "info", "under 44 px is a recommendation, never an issue");
  const inline = await review(`<p>Read the <a href="#a">terms</a> and <a href="#b">privacy</a> notes before you continue.</p>`);
  assert.equal(check(inline, /WCAG 2\.2/)?.status, "ok", "links inside a sentence are exempt");
  const big = await review(`<button style="width:48px;height:48px">ok</button>`);
  assert.equal(check(big, /WCAG 2\.2/)?.status, "ok"); assert.equal(check(big, /44×44/), undefined);
});

test("sideways scrolling names the element that reaches past the screen edge", async () => {
  const r = await review(`<div class="hero"><div class="banner" style="width:900px;height:10px;background:#ccc"></div></div>`);
  const c = check(r, /Mobile layout/)!;
  assert.equal(c.status, "issue"); assert.match(c.detail, /div\.banner/);
});

test("keyboard: a trap and missing focus styles are issues; reflow at 320 px; fixed bars on a phone", async () => {
  const good = await review(`<a href="#a">One</a> <button>Two</button> <input aria-label="Three">`);
  assert.equal(check(good, /Keyboard access/)?.status, "ok", JSON.stringify(good.checks));
  assert.equal(check(good, /Focus visible/)?.status, "ok", "the browser's own focus ring counts");
  assert.equal(check(good, /Keyboard access/)?.module, "accessibility");
  const trap = await review(`<button>Before</button><input id="t" aria-label="trap" onkeydown="if(event.key==='Tab'){event.preventDefault()}"><button>After</button>`);
  assert.equal(check(trap, /Keyboard access/)?.status, "issue"); assert.match(check(trap, /Keyboard access/)!.detail, /stuck on input#t/);
  const hidden = await review(`<style>a:focus,button:focus{outline:none}</style><a href="#x">Link</a><button>Go</button>`);
  assert.equal(check(hidden, /Focus visible/)?.status, "issue"); assert.match(check(hidden, /Focus visible/)!.detail, /2 control/);
  const wide = await review(`<div class="fixed" style="width:600px;height:20px;background:#eee"></div>`);
  assert.equal(check(wide, /Reflow/)?.status, "issue"); assert.match(check(wide, /Reflow/)!.detail, /div\.fixed/);
  const bars = await review(`<header style="position:fixed;top:0;left:0;right:0;height:200px;background:#333"></header><footer style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#333"></footer><p>text</p>`);
  assert.equal(check(bars, /Fixed bars/)?.status, "issue"); assert.match(check(bars, /Fixed bars/)!.detail, /3\d%/);
});

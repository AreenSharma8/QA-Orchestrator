import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { keyboardCheck } from "@qa/runner/a11y-keyboard.ts";

/** The operated accessibility checks: real traps and real sideways scrolling are found; a video player and a clipped banner are not mistaken for them. */
let b: Browser; before(async () => { b = await chromium.launch(); }); after(async () => { await b?.close(); });
const links = (n: number) => Array.from({ length: n }, (_, i) => `<p><a href="#${i}">link ${i}</a></p>`).join("");
const check = async (body: string, style = "") => { const p = await b.newPage(); try { await p.setContent(`<!doctype html><html lang="en"><style>body{margin:0}${style}</style><body>${body}</body></html>`); return await keyboardCheck(p); } finally { await p.close(); } };

test("a video player with controls is not a keyboard trap: Tab goes through it to the links after it", async () => {
  const r = await check(`${links(2)}<video controls width="300" height="150"></video><audio controls></audio>${links(4)}`);
  assert.equal(r.trap, undefined, JSON.stringify(r)); assert.ok(r.reached >= 7, `reached ${r.reached}`);
});
test("a control that swallows Tab is a trap", async () => {
  const r = await check(`${links(2)}<input id="t" onkeydown="if(event.key==='Tab')event.preventDefault()">${links(4)}`);
  assert.match(r.trap ?? "", /input#t/);
});
test("320 px: content that really scrolls sideways is found; a clipped moving banner is not", async () => {
  assert.ok((await check('<div id="wide" style="width:500px;height:20px">x</div>')).reflow.overflow > 100);
  const banner = '<div class="m"><ul style="width:3000px;height:20px;margin:0">x</ul></div>';
  assert.equal((await check(banner, "body{overflow-x:clip}")).reflow.overflow, 0); assert.equal((await check(banner, ".m{overflow:hidden}")).reflow.overflow, 0);
});

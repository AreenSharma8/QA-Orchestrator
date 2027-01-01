import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";
import { exploreGraph, wouldSend } from "@qa/runner/explore/crawl.ts";
import { isShareLink, refusesPrograms } from "@qa/runner/explore/survey.ts";
import { detectPlaybooks } from "@qa/runner/explore/playbook.ts";
import { watchSleep } from "@qa/runner/resilient.ts";
import { SCAN_PROFILES } from "@qa/core/scan-profile.ts";

/** A salon like the one that showed the gap: pages opened by buttons (no links), the same button many times, a booking page. */
const HOME = `<title>Salon</title><h1>Salon</h1><button onclick="go('/services')">All services</button>${'<button onclick="go(\'/booking\')">BOOK NOW</button>'.repeat(12)}
  <button aria-label="Next items">&gt;</button><button aria-label="Go to page 1">1</button><button onclick="post('/api/like')">Like</button>`;
const BOOKING = `<title>Booking</title><h1>Book your visit</h1><label>Name <input id=n></label><label>Phone <input id=p></label><button onclick="post('/api/bookings')">Book appointment</button>
  <form onsubmit="post('/api/contact');return false"><label>Message <input id=m></label><button>Go</button></form><button onclick="document.getElementById('h').hidden=false">Opening hours</button><p id=h hidden>9 to 5</p>`;
const SCRIPT = `<script>const go=(u)=>location.href=u;const post=(u)=>fetch(u,{method:'POST'});</script>`;

test("Quick scan: opens the pages behind buttons, tries different buttons first, and sends nothing", async () => {
  const seen: string[] = [];
  const srv = http.createServer((q, r) => { seen.push(`${q.method} ${q.url}`); r.setHeader("content-type", "text/html"); r.end(`<!doctype html><html lang=en>${SCRIPT}${q.url === "/booking" ? BOOKING : q.url === "/" ? HOME : "<title>Services</title><h1>Services</h1>"}`); });
  await new Promise<void>((d) => srv.listen(0, "127.0.0.1", d));
  const b = await chromium.launch();
  try {
    const p = await b.newPage(), quick = SCAN_PROFILES.quick;
    const g = await exploreGraph(p, `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`, { classifier: false, logoutAtEnd: false, site: false, maxSteps: 8, maxDepth: quick.maxDepth, lookOnly: quick.lookOnly });
    const names = g.edges.map((e) => e.elementName);
    assert.ok(seen.includes("GET /booking"), "the booking page, reachable only by a button, was opened");
    assert.ok(seen.includes("GET /services"));
    assert.ok(names.includes("Opening hours"), `a harmless button on the page behind it was tried: ${names.join(", ")}`);
    assert.ok(names.slice(0, 4).filter((n) => n === "BOOK NOW").length <= 1, "the same button is not repeated before the others");
    assert.deepEqual(seen.filter((x) => x.startsWith("POST")), [], "no form, booking or like was sent");
    const why = g.states.flatMap((s) => s.elements).filter((e) => ["Book appointment", "Go", "Like"].includes(e.name));
    assert.ok(why.length >= 3 && why.every((e) => e.status === "blocked" && /may send or save/.test(e.reason ?? "")), "and the report says why");
  } finally { await b.close(); srv.closeAllConnections(); srv.close(); }
});

test("wouldSend: a search and a link are never held back; a Book button is only beside the booking's fields", () => {
  const el = (name: string, x = {}) => ({ id: name, role: "button", tag: "button", type: "button", name, key: name, status: "untried", ...x }) as never;
  const field = el("Name", { field: true });
  assert.equal(wouldSend(el("Book now"), []), false);
  assert.equal(wouldSend(el("Book now"), [field, field]), true);
  for (const n of ["Submit", "Send message", "+ Create bill", "Save", "Confirm booking"]) assert.equal(wouldSend(el(n), []), true, n);
  for (const n of ["Search", "Menu", "+ Add Bill", "Switch to dark mode"]) assert.equal(wouldSend(el(n), []), false, n);
  assert.equal(wouldSend(el("Paid Pending", { tag: "select", role: "combobox" }), []), true, "a status in a table");
  assert.equal(wouldSend(el("All Services Haircut", { tag: "select", role: "combobox" }), []), false, "a filter");
  assert.equal(wouldSend(el("Send us a note", { href: "https://x.test/contact" }), []), false);
});

test("share buttons are not contact or profile links; a network that refuses programs is not a broken link", () => {
  for (const u of ["https://wa.me/?text=Hi", "mailto:?subject=A&body=B", "https://www.linkedin.com/sharing/share-offsite/?url=x", "https://twitter.com/intent/tweet?text=x", "https://www.facebook.com/sharer/sharer.php?u=x", "https://t.me/share/url?url=x"]) assert.equal(isShareLink(u), true, u);
  for (const u of ["https://wa.me/919377681843?text=Hi", "https://wa.me/", "mailto:", "mailto:a@b.co?subject=A", "https://www.facebook.com/share/18kuGtgVyh/", "https://www.linkedin.com/in/someone", "https://x.com/someone"]) assert.equal(isShareLink(u), false, u);
  assert.equal(refusesPrograms(999), true); assert.equal(refusesPrograms(404), false);
});

test("site type: one with its own marks (identifiedBy) needs one of them", () => {
  const cap = (id: string) => ({ id, any: [{ name: id }] }), pb = { name: "guidance", identifiedBy: ["mentor"], capabilities: ["book", "mentor", "blog", "contact"].map(cap), checks: [], file: "" };
  const page = (...n: string[]) => [{ id: "s", elements: n.map((name) => ({ id: name, name })) }] as never;
  assert.deepEqual(detectPlaybooks([pb], page("book", "blog", "contact")), []);
  assert.deepEqual(detectPlaybooks([pb], page("book", "mentor")), ["guidance"]);
});

test("sleep: a long gap in the clock is reported, a busy computer is not", async () => {
  let clock = 0; const gaps: number[] = [];
  const stop = watchSleep((ms) => gaps.push(ms), { everyMs: 5, atLeastMs: 60_000, now: () => clock });
  const hold = setInterval(() => {}, 1000), tick = () => new Promise((r) => setTimeout(r, 40));
  await tick(); clock += 20_000; await tick(); assert.deepEqual(gaps, []);
  clock += 3 * 3600_000; await tick(); stop(); clearInterval(hold);
  assert.equal(gaps.length, 1); assert.ok(gaps[0] > 10_000_000);
});

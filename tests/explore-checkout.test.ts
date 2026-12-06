import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { Classifier } from "@qa/runner/explore/classify.ts";
import { exploreGraph, type ExploreOptions } from "@qa/runner/explore/crawl.ts";
import { TestData } from "@qa/runner/explore/data.ts";
import type { SiteProfile } from "@qa/runner/explore/journey.ts";
import type { ExploreGraph } from "@qa/runner/explore/graph.ts";

/**
 * Checkout: a confirmation screen never counts. A prepaid order passes only when the gateway succeeded AND the site
 * recorded the order as paid; an order shown as placed with its payment not done is a defect of the site. On the
 * fixture's shop, which (like the beta site) creates a Razorpay order as "Order Placed" with payment false as soon as
 * the payment window opens; settings.verifyBroken makes its payment verification fail.
 */
let site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-checkout-"));
before(async () => { for (const k of ["QA_LLM_BASE_URL", "QA_LLM_MODEL"]) delete process.env[k]; site = await startExploreSite(); browser = await chromium.launch(); });
after(async () => { await browser?.close(); site?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
const profile = (journey: SiteProfile["journey"]): SiteProfile => ({ site: "127.0.0.1", journey, exploreRest: false, file: path.join(tmp, "127.0.0.1.yaml") });
const shop: SiteProfile["journey"] = [
  { open_items: { section: "latest collection", count: 1, path: "/gate/k/home" } },
  { add_to_cart: null }, { cart: null },
  { checkout: { payment: ["razorpay", "cod"], orders_path: "/gate/k/orders" } },
];
const run = async (o: Partial<ExploreOptions>) => {
  const p = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  try { return await exploreGraph(p, `${site.url}/gate/login`, { classifier: new Classifier({ model: false }), data: new TestData({ seed: 8 }), signIn: { mode: "signup" }, evidenceDir: path.join(tmp, "ev"), logoutAtEnd: false, orders: "auto", ...o }); } finally { await p.close(); }
};
const step = (g: ExploreGraph, re: RegExp) => g.site!.journey.find((j) => re.test(j.name))!;

test("prepaid (Razorpay test mode): the test card, Success on the test bank page, and the order recorded as paid", async () => {
  let partials = 0;
  const g = await run({ site: profile(shop), onProgress: () => { partials++; } });
  const c = step(g, /Checkout with Razorpay/);
  assert.equal(c.result, "pass", JSON.stringify(c));
  assert.match(c.details.join(" | "), /Razorpay: (Cards → )?Razorpay's test Visa card → .*expiry \d\d\/\d\d → CVV → Continue → Razorpay's bank page opened → Success on Razorpay's test bank page/);
  assert.match(c.details.join(" | "), /order found \(the site's order data\): status "Order Placed", payment paid, method Razorpay/);
  assert.ok(!g.findings!.some((f) => f.check === "unpaid_order_placed"));
  assert.ok(partials >= 4, `a partial report after every step (${partials})`);
});

test("an order shown as placed while its payment did not complete is a defect; Cash on Delivery is then tried", async () => {
  site.settings.verifyBroken = true;
  try {
    const g = await run({ site: profile(shop) });
    const rz = step(g, /Checkout with Razorpay/), cod = step(g, /Checkout with Cash on Delivery/);
    assert.equal(rz.result, "fail");
    assert.match(rz.details.join(" | "), /payment NOT paid/);
    const bug = g.findings!.find((f) => f.check === "unpaid_order_placed")!;
    assert.ok(bug, "reported as a site defect");
    assert.match(bug.actual!, /the order list shows "Order Placed" with payment NOT done \(Razorpay\); the gateway reported success/);
    assert.equal(cod.result, "pass", JSON.stringify(cod));
    assert.match(cod.details.join(" | "), /method COD/);
  } finally { site.settings.verifyBroken = false; }
});

test("orders off: the checkout is not attempted", async () => {
  const g = await run({ site: profile(shop), orders: "off" });
  assert.match(step(g, /^Checkout$/).details.join(" "), /orders are off for this run/);
});

test("stopping: the steps after the stop are skipped and reported as such; the run still returns its results", async () => {
  // Stopped right after the first journey step (as Ctrl+C or Cancel would): the rest is skipped, the results come back.
  let stop = false;
  const g = await run({ site: profile(shop), isStopped: () => stop, onProgress: (pg) => { if ((pg.site?.journey.length ?? 0) >= 1) stop = true; } });
  const j = g.site!.journey;
  assert.equal(j[0].result, "pass");
  assert.ok(j.slice(1).length >= 1 && j.slice(1).every((x) => x.result === "skipped" && /the run was stopped/.test(x.details.join(" "))), JSON.stringify(j));
});

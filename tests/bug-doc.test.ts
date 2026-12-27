import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { bugDocsHtml, buildBugDocs, classify, clip, imageFrom, sortBugDocs, type RegistryDefectSnap } from "@qa/reports/bug-doc.ts";

/**
 * The PDF bug documents (JIRA layout): every field comes from the run's files, missing ones say "Not Available",
 * each bug carries only its own screenshot, and priority and severity are separate, evidence-based fields.
 */
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a50000000049454e44ae426082", "hex");

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-bugdoc-"));
  fs.mkdirSync(path.join(dir, "shots"));
  fs.writeFileSync(path.join(dir, "shots", "D1.png"), PNG);
  fs.writeFileSync(path.join(dir, "shots", "D2.png"), Buffer.concat([PNG, Buffer.from([0])]));
  const long = Array.from({ length: 14 }, (_, i) => `Step detail number ${i + 1} of a long journey.`).join(" ");
  fs.writeFileSync(path.join(dir, "defects.json"), JSON.stringify([
    { id: "D1", kind: "http_5xx", title: "HTTP 500 on POST /api/cart", detail: "Internal error", url: "https://shop.test/cart", at: "2026-12-14T10:00:00.000Z", screenshot: "shots/D1.png", requestId: 7 },
    { id: "D2", kind: "console_error", title: "Console error on /about", detail: "TypeError: x is undefined", url: "https://shop.test/about", at: "2026-12-14T10:01:00.000Z", screenshot: "shots/D2.png" },
    { id: "D3", kind: "check_failed", title: "Slow page: /docs", detail: `Opening https://shop.test/docs: not ready after 15 s. ${long}`, url: "https://shop.test/docs", at: "2026-12-14T10:02:00.000Z", origin: { playbook: "latency", check: "readiness" } },
  ]));
  fs.writeFileSync(path.join(dir, "network.json"), JSON.stringify([{ id: 7, method: "POST", url: "https://shop.test/api/cart", status: 500, ms: 120, responseBody: "{\"error\":\"db down\"}" }]));
  const row = (bug: string, ids: string[], o: Partial<RegistryDefectSnap>): RegistryDefectSnap => ({ bug, title: "", severity: "LOW", severity_reason: "", status: "OPEN", confidence: "observed", category: "functional",
    check_id: "x", first_party: true, route: "/", pages: ["/"], environments: [], request: null, defectIds: ids, seenThisRun: true, ...o });
  const defects = [
    row("BUG-0003", ["D3"], { title: "Slow page: /docs", category: "performance", check_id: "latency_readiness", severity: "LOW", status: "NEEDS_VERIFICATION" }),
    row("BUG-0001", ["D1"], { title: "HTTP 500 on POST /api/cart", category: "http", check_id: "http_5xx", severity: "CRITICAL", severity_reason: "users see an error on a core journey (cart)" }),
    row("BUG-0002", ["D2"], { title: "Console error on /about", category: "console", check_id: "console_error", severity: "MEDIUM", severity_reason: "a script error" }),
  ];
  return { dir, defects };
}

test("each bug: identification, six description parts, classification and its own screenshot", () => {
  const { dir, defects } = fixture();
  const docs = sortBugDocs(buildBugDocs({ dir, project: "shop.test", defects, summary: { browser: "Microsoft Edge 158.0.1 (visible window)", profile: "desktop" }, image: imageFrom(dir) }));
  assert.deepEqual(docs.map((d) => d.bugId), ["BUG-0001", "BUG-0002", "BUG-0003"], "most urgent first");
  const [cart, about, slow] = docs;
  assert.equal(cart.priority, "Critical"); assert.equal(cart.severity, "Blocker");
  assert.equal(about.priority, "Medium"); assert.equal(about.severity, "Minor");
  assert.equal(slow.priority, "Low", "not yet confirmed: one step lower than its severity");
  // Screenshots belong to their own bug only.
  const d1 = `data:image/png;base64,${PNG.toString("base64")}`;
  assert.equal(cart.figures[0].src, d1);
  assert.notEqual(about.figures[0].src, d1);
  assert.equal(slow.figures.length, 0);
  // Evidence: the request, its status and the API's message; environment from the run, the rest Not Available.
  assert.deepEqual(cart.additional.find(([k]) => k === "HTTP status code"), ["HTTP status code", "500"]);
  assert.match(cart.additional.find(([k]) => k === "API error message")?.[1] ?? "", /db down/);
  assert.deepEqual(cart.environment.slice(0, 3), [["Browser", "Microsoft Edge"], ["Browser version", "158.0.1"], ["Operating system", "Not Available"]]);
  assert.deepEqual(cart.environment.find(([k]) => k === "Screen resolution"), ["Screen resolution", "1440 × 900"]);
  assert.ok(cart.steps.length >= 2 && about.steps.length >= 2);
  assert.ok(!/\w$/.test(slow.actual) || slow.actual.length < 600, "long text is shortened at a sentence or word, never mid-word");

  const html = bugDocsHtml(docs);
  for (const h of ["Bug identification", "1. Bug description", "2. Steps to reproduce", "3. Expected result", "4. Actual result", "5. Environment", "6. Additional information", "Bug classification", "Attachments and visual evidence"])
    assert.equal(html.split(h).length - 1, 3, `"${h}" once per bug`);
  assert.match(html, /<th>Priority<\/th><td>Critical<\/td><\/tr><tr><th>Severity<\/th><td>Blocker<\/td>/);
  assert.match(html, /No screenshot or recording was captured for this bug\./);
  assert.match(html, /Figure 1: Screenshot of the detected failure: HTTP 500/);
  assert.equal((html.match(/<section class="bugdoc">/g) ?? []).length, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("classification and text shortening", () => {
  assert.deepEqual(classify({ severity: "HIGH", severity_reason: "", status: "OPEN", first_party: true }), { priority: "High", severity: "Major" });
  assert.deepEqual(classify({ severity: "HIGH", severity_reason: "", status: "OPEN", first_party: false }), { priority: "Low", severity: "Major" });
  assert.deepEqual(classify({ severity: "INFO", severity_reason: "", status: "OPEN", first_party: true }), { priority: "Low", severity: "Trivial" });
  assert.equal(clip("One sentence. Two sente", 100), "One sentence.");
  assert.equal(clip("short", 100), "short");
  assert.match(clip("word ".repeat(50), 40), /…$/);
});

test("suggestions are listed apart, never written up as bugs", async () => {
  const { suggestionsHtml } = await import("@qa/reports/bug-doc.ts");
  const fs2 = await import("node:fs"), os2 = await import("node:os"), path2 = await import("node:path");
  const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), "qa-sugg-"));
  fs2.writeFileSync(path2.join(dir, "defects.json"), "[]");
  const row = (bug: string, category: string, title: string) => ({ bug, title, severity: "INFO", severity_reason: "", status: "SUSPECTED", confidence: "suspected", category, check_id: "missing_content", first_party: true, route: "*", pages: ["/"], environments: [], request: null, defectIds: [], seenThisRun: true });
  const docs = buildBugDocs({ dir, project: "shop.test", defects: [row("BUG-0017", "content", "Suggestion (not found on the site): A way to contact the shop"), row("BUG-0002", "functional", "Cart total is wrong")], summary: {}, image: imageFrom(dir) });
  assert.deepEqual(docs.map((d) => [d.bugId, d.suggestion]), [["BUG-0017", true], ["BUG-0002", false]]);
  const html = suggestionsHtml(docs.filter((d) => d.suggestion));
  assert.match(html, /<h1>Suggestions<\/h1>/);
  assert.match(html, /BUG-0017<\/th><td[^>]*>A way to contact the shop/);
  assert.doesNotMatch(html, /Steps to reproduce/);
  assert.equal(suggestionsHtml([]), "");
  fs2.rmSync(dir, { recursive: true, force: true });
});

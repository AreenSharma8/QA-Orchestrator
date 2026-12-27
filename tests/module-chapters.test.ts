import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The run report: one chapter per selected module in the module order, KPIs and charts from the run's files, and
// "How to improve" only when the run has a concrete fix for that module.
test("module chapters: order, KPIs, charts, suggestions only with a real fix", async () => {
  const { moduleChaptersHtml } = await import("@qa/reports/module-chapters.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-chapters-"));
  try {
    fs.mkdirSync(path.join(dir, "explore"));
    fs.writeFileSync(path.join(dir, "explore", "lighthouse.json"), JSON.stringify([{ path: "/", scores: { performance: 0.42 }, metrics: { lcpMs: 5200 }, failed: [{ title: "Reduce unused JavaScript" }] }]));
    fs.writeFileSync(path.join(dir, "reliability.json"), JSON.stringify([{ scenario: "api_errors", path: "/", assertions: [{ expected: "the page still shows content", actual: "blank", passed: false }] }]));
    const row = (id: string, label: string, selected = true) => ({ id, label, selected, ran: selected, verdict: "FAILED", runNow: 3, planned: 3, confirmed: 1, toVerify: 0, note: "" });
    const doc = (moduleId: string, summary: string) => ({ project: "p", bugId: `BUG-${summary.length}`, summary, description: "d", steps: [], expected: "x", actual: "y", environment: [], additional: [], priority: "High", severity: "Major", component: "c", category: "c", status: "OPEN", assignee: "", moduleId, moduleLabel: moduleId, suggestion: false, counted: true, figures: [], references: [] }) as never;
    const html = moduleChaptersHtml({ dir, ui: [], modules: [row("functional", "Functional testing"), row("performance", "Performance testing"), row("load", "Load & stress testing", false), row("security", "Security testing"), row("accessibility", "Accessibility testing"), row("reliability", "Reliability & resilience")],
      docs: [doc("accessibility", "Accessibility: color-contrast (Elements must meet minimum color contrast ratio thresholds)"), doc("functional", "Request failed: GET /x")],
      security: { zapNote: "ZAP ran", checked: [], findings: [{ id: "S1", risk: "Medium", title: "CSP header not set", where: ["/"], description: "d", solution: "Set a Content-Security-Policy header.", source: "Header check" }] } });
    const order = [...html.matchAll(/<h1>([^<]+)<\/h1>/g)].map((m) => m[1]);
    assert.deepEqual(order, ["Functional testing", "Performance testing", "Security testing", "Accessibility testing", "Reliability &amp; resilience"], "selected modules only, in order");
    assert.match(html, /Chapter 1<\/div><h1>Functional testing/);
    const chap = (name: string) => html.split('<section class="mchap"><div class="mno">').find((c) => c.includes(`<h1>${name}`)) ?? "";
    assert.match(chap("Performance testing"), /42 · Fail/, "the score bar carries its status word");
    assert.match(chap("Performance testing"), /Lighthouse flags &quot;Reduce unused JavaScript&quot; on \//);
    assert.match(chap("Security testing"), /How to improve[\s\S]*Set a Content-Security-Policy header/);
    assert.match(chap("Accessibility testing"), /dequeuniversity\.com\/rules\/axe\/4\.10\/color-contrast/);
    assert.match(chap("Reliability &amp; resilience"), /How to improve[\s\S]*the page still shows content/);
    assert.doesNotMatch(chap("Functional testing"), /How to improve/, "no concrete fix in the data: no suggestions");
    assert.match(chap("Functional testing"), /1 confirmed defect\(s\) from this module follow/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

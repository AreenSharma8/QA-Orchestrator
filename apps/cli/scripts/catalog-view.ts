// usage: catalog-view <catalog.json> <out.html> [diff.json]
// Writes a readable page of every test case in a catalog (to review before a run), optionally with the pending diff.
import fs from "node:fs";
import type { Catalog } from "@qa/core/catalog/types.ts";

const [file, out, diffFile] = process.argv.slice(2);
const c = JSON.parse(fs.readFileSync(file, "utf8")) as Catalog;
const diff = diffFile && fs.existsSync(diffFile) ? (JSON.parse(fs.readFileSync(diffFile, "utf8")) as { against: string; text: string }) : undefined;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[x]!));
const groupOf = (id: string) => id.replace(/-.*/, "");
const label: Record<string, string> = { P: "Page checks (logged out)", LP: "Page checks (logged in)", AUTH: "Login-protected pages", NAV: "Navigation", F: "Forms: login and sign-up", SHOP: "Shop flow", J01: "End-to-end user journey", API: "APIs", SEC: "Security" };
const groups = new Map<string, typeof c.cases>();
for (const x of c.cases) { const g = x.id.startsWith("J") ? "J01" : groupOf(x.id); groups.set(g, [...(groups.get(g) ?? []), x]); }
const order = ["F", "J01", "P", "LP", "AUTH", "NAV", "SHOP", "API", "SEC"];
const sections = [...groups.keys()].sort((a, b) => (order.indexOf(a) + 99) % 99 - (order.indexOf(b) + 99) % 99).map((g) => {
  const rows = groups.get(g)!.map((x) => `<tr><td><code>${esc(x.id)}</code><br/><small>v${x.version}</small></td><td>${esc(x.page)}</td><td>${esc(x.feature)}</td><td><ol>${x.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></td><td>${esc(x.expected)}</td><td class="${x.severity}">${esc(x.severity)} (${x.weight})</td><td>${x.mode === "credentialed" ? "needs login" : "public"}</td></tr>`).join("");
  return `<h2>${esc(label[g] ?? g)} <small>(${groups.get(g)!.length})</small></h2><table><tr><th>ID</th><th>Page</th><th>Feature</th><th>Steps</th><th>Expected result</th><th>Severity (weight)</th><th>Mode</th></tr>${rows}</table>`;
}).join("");
const pub = c.cases.filter((x) => x.mode === "public").length;
fs.writeFileSync(out, `<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>Test cases: ${esc(c.site)}</title><style>
body{font:14px/1.45 system-ui,sans-serif;margin:24px;color:#1b1f24}table{border-collapse:collapse;width:100%;margin-bottom:18px}th,td{border:1px solid #d0d7de;padding:5px 8px;vertical-align:top;text-align:left}th{background:#f6f8fa}
ol{margin:0;padding-left:18px}.critical{color:#fff;background:#cf222e}.high{color:#cf222e;font-weight:700}.medium{color:#9a6700}.low{color:#57606a}pre{background:#f6f8fa;padding:10px;white-space:pre-wrap}.tag{display:inline-block;padding:2px 8px;border-radius:10px;background:#ddf4ff}
</style></head><body>
<h1>Test cases: ${esc(c.site)}</h1>
<p><span class="tag">${c.status === "approved" ? `approved v${c.version}` : "PROPOSED (waiting for your approval)"}</span> &middot; ${c.cases.length} cases (${pub} public, ${c.cases.length - pub} need login) &middot; hash <code>${esc(c.catalogHash.slice(0, 12))}</code> &middot; generated from discovery of <code>${esc(c.baseUrl)}</code></p>
<p>Weights: critical 10, high 5, medium 3, low 1. Score per category = passed weight / (passed + failed) weight. Blocked, skipped and flaky cases do not change the score.</p>
${diff ? `<h2>Changes against ${esc(diff.against)}</h2><pre>${esc(diff.text)}</pre>` : ""}
${sections}
</body></html>`);
console.log(out);

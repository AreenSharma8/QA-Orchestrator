/**
 * Renders the bug documents of one run as a PDF without the database: npx tsx scripts/sample-bug-pdf.ts <runs-web/sid> [out.pdf]
 * Used to check the bug-report layout (sample PDF for review); the app's PDFs go through packages/reports/src/pdf.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { BUG_DOC_CSS, bugDocsHtml, buildBugDocs, imageFrom, sortBugDocs, type RegistryDefectSnap } from "../packages/reports/src/bug-doc.ts";

const dir = path.resolve(process.argv[2] ?? "");
const out = path.resolve(process.argv[3] ?? path.join(dir, "reports", "bug-reports-sample.pdf"));
const reg = JSON.parse(fs.readFileSync(path.join(dir, "registry.json"), "utf8")) as { project: string; defects: RegistryDefectSnap[] };
const summary = JSON.parse(fs.readFileSync(path.join(dir, "summary.json"), "utf8"));
const docs = sortBugDocs(buildBugDocs({ dir, project: reg.project, defects: reg.defects.filter((d) => d.seenThisRun), summary, image: imageFrom(dir) }));
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Bug reports</title><style>body{margin:0}${BUG_DOC_CSS}.bugdoc:first-child{break-before:auto}</style>${bugDocsHtml(docs)}</html>`;
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out.replace(/\.pdf$/, ".html"), html);
const b = await chromium.launch();
const p = await (await b.newContext()).newPage();
await p.setContent(html, { waitUntil: "load" });
await p.pdf({ path: out, format: "A4", printBackground: true, displayHeaderFooter: true, headerTemplate: "<span></span>",
  footerTemplate: `<div style="font:8px Segoe UI,sans-serif;color:#555;width:100%;padding:0 14mm;display:flex;justify-content:space-between"><span>Bug reports · ${reg.project}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
  margin: { top: "16mm", bottom: "18mm", left: "16mm", right: "16mm" } });
await b.close();
console.log(`${docs.length} bug(s) → ${out}`);
console.log(docs.map((d) => `${d.bugId} ${d.priority}/${d.severity} steps=${d.steps.length} figs=${d.figures.length} add=${d.additional.length}`).join("\n"));

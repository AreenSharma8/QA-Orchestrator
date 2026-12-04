// usage: embed-report <run-dir>  -> writes <run-dir>/report.standalone.html (images/videos inlined)
import fs from "node:fs";
import path from "node:path";
import { embedAssets } from "@qa/pipeline/embed.ts";
const dir = path.resolve(process.argv[2] ?? "");
const src = path.join(dir, "report.html");
const r = embedAssets(fs.readFileSync(src, "utf8"), dir);
const out = path.join(dir, "report.standalone.html");
fs.writeFileSync(out, r.html);
console.log(`${out}\nembedded ${r.embedded} asset(s); not embedded: ${r.skipped.length ? r.skipped.join(", ") : "none"}; size ${(fs.statSync(out).size / 1e6).toFixed(1)} MB`);

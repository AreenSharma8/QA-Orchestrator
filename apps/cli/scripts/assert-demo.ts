// CI gate for the seeded demo: every seeded bug must be caught, and every finding must link to evidence that exists on disk.
import fs from "node:fs";
import path from "node:path";
import type { Finding } from "@qa/core/types.ts";

const runsDir = path.resolve(process.argv[2] ?? "runs");
const runs = fs.readdirSync(runsDir).filter((d) => d.startsWith("run-")).sort();
const dir = path.join(runsDir, runs[runs.length - 1]);
const findings: Finding[] = JSON.parse(fs.readFileSync(path.join(dir, "findings.json"), "utf8"));
const expected = ["static:hardcoded-secret", "static:eval-usage", "security-header:content-security-policy", "cookie-flags:sid", "api:user 3", "api:order total", "route-load:/about", "network-clean:/", "a11y-smoke:/", "responsive-overflow:/", "workflow:contact form submit shows thanks"];
const missing = expected.filter((t) => !findings.some((f) => f.test_name === t));
const noEvidence = findings.filter((f) => ![...f.evidence_refs, f.raw_output_ref].every((e) => e && fs.existsSync(path.join(dir, e))));
console.log(`run ${path.basename(dir)}: ${findings.length} findings; missing seeded: ${missing.length}; findings with missing evidence files: ${noEvidence.length}`);
if (missing.length || noEvidence.length) { console.error({ missing, noEvidence: noEvidence.map((f) => f.test_name) }); process.exit(1); }

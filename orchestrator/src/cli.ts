import fs from "node:fs";
import path from "node:path";
import type { QaConfig, Scope } from "./types.ts";
import { runPipeline } from "./pipeline.ts";
import { openStore } from "./store.ts";
import { dockerAvailable, type Isolation } from "./executor.ts";
import { loadTestData } from "./testdata.ts";

function flags(argv: string[]) {
  const f: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith("--")) { const k = argv[i].slice(2); const n = argv[i + 1]; if (n && !n.startsWith("--")) { f[k] = n; i++; } else f[k] = true; }
  return f;
}

// Load ./.env (git-ignored) if present; real environment variables take precedence.
try { if (fs.existsSync(".env")) process.loadEnvFile(".env"); } catch (e) { console.error("warning: could not read .env:", (e as Error).message); }

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const f = flags(rest);
  if (cmd === "run") {
    const configPath = path.resolve(String(f.config ?? "qa.config.json"));
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8")) as QaConfig;
    const repoDir = path.resolve(String(f.repo ?? path.dirname(configPath)));
    // Test data (accounts, address, payment test values) -> QA_SECRET_* env vars. Default: testdata.local.json next to the config.
    const tdFile = path.resolve(String(f.testdata ?? path.join(path.dirname(configPath), "testdata.local.json")));
    const loaded = loadTestData(tdFile);
    if (loaded.length) console.log(`test data: loaded ${loaded.length} value(s) from ${path.relative(process.cwd(), tdFile)} (values not shown)`);
    const host = new URL(cfg.baseUrl).hostname;
    if (f.watch) process.env.QA_HEADED = "1"; // --watch: visible, slowed browser window (forces local mode)
    const isolation = (f.watch ? "local" : String(f.isolation ?? "local")) as Isolation;
    if (isolation === "docker" && !dockerAvailable()) throw new Error("--isolation docker requested but Docker is not available");
    const extra = String(f["allow-hosts"] ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean); // hosts the page may load from (API/CDN); browser sub-requests only
    const scope: Scope = { allowedHosts: [host, ...extra], allowPrivate: !!f["allow-private"], authorizedBy: String(f["authorized-by"] ?? "") };
    const store = await openStore(path.resolve(String(f.data ?? "data")));
    const fixed = !!f.fixed;
    const out = await runPipeline({ project: String(f.project ?? cfg.name), config: cfg, repoDir, scope, isolation, store, outDir: path.resolve(String(f.out ?? "runs")), testCasesFile: path.join(path.dirname(configPath), "testcases.json"), revision: f.revision ? String(f.revision) : fixed ? "demo-fixed" : undefined, zap: !!f.zap, startApp: f.start ? { env: fixed ? { FIXED: "1" } : {} } : undefined, onProgress: (m) => console.log(m) });
    await store.close();
    const s = out.score;
    console.log(`\nrun ${out.run_id} @ ${out.commit}\nscore: ${s.overall ?? "n/a"}${s.provisional ? " (provisional)" : ""} confidence=${s.confidence.level}`);
    for (const c of s.categories) console.log(`  ${c.label}: ${c.assessed ? c.score : "Not assessed"}`);
    console.log(`findings: ${out.findings.length}\nreport: ${out.reportHtml}${out.reportPdf ? "\npdf: " + out.reportPdf : ""}`);
  } else if (cmd === "serve") {
    const { serve } = await import("./server.ts");
    await serve(Number(f.port ?? process.env.PORT ?? 8080));
  } else {
    console.log("usage: qa run --config <qa.config.json> --repo <dir> --authorized-by <text> [--allow-private] [--start] [--fixed] [--isolation local|docker] [--zap] [--project name] [--revision sha]\n       qa serve [--port 8080]");
    process.exit(cmd ? 1 : 0);
  }
}
main().catch((e) => { console.error("error:", e.message ?? e); process.exit(1); });

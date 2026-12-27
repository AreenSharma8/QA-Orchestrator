import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { LiveEvent } from "@qa/core/events.ts";

/**
 * Gap 7: full retest for release sign-off. With fullRetest set, the cross-browser grid covers EVERY page of the site
 * (not the small rotating subset), and the run says every page is re-inspected. A five-page fixture is enough to show
 * the grid receiving all five, which the profile's small gridPages cap would otherwise trim.
 */
test("full retest covers every page in the grid and announces no reuse", { timeout: 600_000 }, async () => {
  const paths = ["/", "/a", "/b", "/c", "/d"];
  const srv = http.createServer((q, r) => {
    if (q.url === "/robots.txt") { r.setHeader("content-type", "text/plain"); return r.end("User-agent: *\nAllow: /\n"); }
    r.setHeader("content-type", "text/html");
    const links = paths.map((p) => `<a href="${p}">${p}</a>`).join(" ");
    r.end(`<!doctype html><html lang="en"><head><title>Full retest ${q.url}</title><meta name="viewport" content="width=device-width"><meta name="description" content="full retest fixture page"></head><body><h1>Page ${q.url}</h1><nav>${links}</nav></body></html>`);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const target = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "qa-fullretest-"));
  const saved = { QA_LIGHTHOUSE: process.env.QA_LIGHTHOUSE, QA_ALLOW_PRIVATE: process.env.QA_ALLOW_PRIVATE, QA_LLM_BASE_URL: process.env.QA_LLM_BASE_URL };
  process.env.QA_LIGHTHOUSE = "0"; process.env.QA_ALLOW_PRIVATE = "1"; delete process.env.QA_LLM_BASE_URL;
  try {
    const { liveRun } = await import("@qa/runner/live-run.ts");
    const { PROFILES } = await import("@qa/core/profiles.ts");
    const events: LiveEvent[] = [];
    let gridPages: string[] = [];
    const s = await liveRun({
      target, outDir: out, profile: PROFILES[0], deadline: Date.now() + 480_000, isCancelled: async () => false, emit: (e) => events.push(e),
      // "explore" is what planFrom adds for the functional module; it drives the walk-through that finds every page.
      plan: { flows: ["public", "explore"], allowPlaceOrder: false, authorizedBy: "test", host: "127.0.0.1", scanProfile: "quick", modules: ["functional", "crossBrowser"], fullRetest: true } as never,
      crossBrowser: { reserveMs: 30_000, run: async (x) => { gridPages = x.pages; x.step("grid stub ran"); return []; } },
    });
    assert.ok(["completed", "defect_detected"].includes(s.outcome), `run ended ${s.outcome}: ${s.error ?? ""}`);
    const steps = s.steps.map((x) => x.text);
    assert.ok(steps.some((t) => /Full retest · every page is re-inspected/.test(t)), "the full-retest step is shown");
    // The grid received every page the walk-through found (all five), not a trimmed rotation.
    const gridPaths = new Set(gridPages.map((u) => new URL(u).pathname));
    for (const p of paths) assert.ok(gridPaths.has(p), `the grid covered ${p} (got ${[...gridPaths].join(", ")})`);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    srv.close(); fs.rmSync(out, { recursive: true, force: true });
  }
});

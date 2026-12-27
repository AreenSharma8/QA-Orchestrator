import fs from "node:fs";
import path from "node:path";
import { writeSteady } from "@qa/core/files.ts";
import type { Defect, NetEntry } from "@qa/data/bus.ts";
import { discoverSpec, evaluate as evaluateContract, probeAuth, type ContractResult } from "./api/contract.ts";
import type { RepoResult } from "./repo-check.ts";
import type { RunInput } from "./live-types.ts";

/** What the API checks read from the run and report to it. */
export interface ApiContext {
  inp: RunInput; target: URL; site: string; net: NetEntry[]; pages: Set<string>; backend: () => string[];
  step: (text: string, status?: "info" | "pass" | "fail" | "warn") => void;
  defect: (d: Omit<Defect, "id" | "at" | "url"> & { url?: string }, shot?: boolean) => Promise<void>;
}
/** The API & backend module's checks: routes from the code, the pull request, and the API contract. */
export function apiChecks({ inp, target, site, net, pages, backend, step, defect }: ApiContext) {
  /** API & backend: each parameter-free route the code defines, requested once on the site with a plain GET (no body,
   * no credentials); other methods and routes with parameters are listed, not called. A 5xx is a server-error defect. */
  async function testRepoRoutes(repo: RepoResult) {
    const safe = (repo.routes ?? []).filter((r) => r.method === "GET" && !r.params).slice(0, 40);
    const tried: { method: string; path: string; status: number; ms: number; type?: string }[] = [];
    for (const r of safe) {
      const u = new URL(r.path, target.origin).toString(), t = Date.now();
      const res = await fetch(u, { redirect: "manual", headers: { "user-agent": "AgenticQA-RouteCheck/1.0", accept: "application/json, */*" }, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
      tried.push({ method: "GET", path: r.path, status: res?.status ?? 0, ms: Date.now() - t, type: res?.headers.get("content-type") ?? undefined });
      if (res && res.status >= 500) await defect({ kind: "check_failed", title: `API route from the code answers ${res.status}: GET ${r.path}`, url: u,
        detail: `Defined in ${r.file} (${repo.url}, ${repo.branch}).\nExpected: an answer below 500\nGot: HTTP ${res.status} ${u}\nGET ${r.path} → ${res.status}`, verification: "confirmed", verificationNote: "a direct request, no browser",
        origin: { playbook: "api", check: "no_http_error", element: `GET ${r.path}` } }, false);
    }
    const j = JSON.parse(fs.readFileSync(path.join(inp.outDir, "repo.json"), "utf8")) as RepoResult & { tried?: typeof tried };
    j.tried = tried; writeSteady(path.join(inp.outDir, "repo.json"), JSON.stringify(j, null, 2));
    const bad = tried.filter((x) => x.status >= 500), missing = tried.filter((x) => x.status === 404);
    step(`Code · ${tried.length} of ${repo.routes!.length} route(s) from the code requested (GET, no parameters; the others are listed in the report, not called): ${bad.length} server error(s)${missing.length ? `, ${missing.length} not found on the site (another base path, or not deployed)` : ""}`, bad.length ? "fail" : "pass");
  }
  /** API & backend: the pull request given in the setup (its changed files → the pages and API endpoints they can affect). */
  async function runPullRequest() {
    if (!inp.plan.pullRequest) return;
    // Only the site's own API (its host and its backend hosts): third-party calls (analytics, fonts) are not the PR's code.
    const own = new Set([target.hostname, ...backend()]);
    const ownHost = (u: string) => { try { return own.has(new URL(u).hostname); } catch { return false; } };
    const { checkPullRequest } = await import("./pull-request.ts");
    await checkPullRequest(inp.plan.pullRequest, { outDir: inp.outDir, pages: [...pages], calls: net.filter((n) => (n.type === "xhr" || n.type === "fetch") && ownHost(n.url)).map((n) => ({ method: n.method, url: n.url, status: n.status, ms: n.ms })), step: (t, st) => step(t, st ?? "info"), token: process.env.QA_GITHUB_TOKEN });
  }
  /** API & backend: the site's calls against its API description (OpenAPI), when one is published, given or in its code. */
  async function runContract(fromRepo?: string) {
    // The description is looked for on the site and, when none is there, on its backend's address(es); an OpenAPI file
    // in the site's repository is used when the site publishes none.
    const given = inp.plan.apiSpec ?? fromRepo;
    let found = await discoverSpec(target.origin, { given });
    for (const h of given ? [] : backend()) { if (found.spec) break; const b = await discoverSpec(`https://${h}`); if (b.spec) found = b; }
    if (!found.spec) {
      writeSteady(path.join(inp.outDir, "contract.json"), JSON.stringify({ source: found.source, given: !!inp.plan.apiSpec, fromRepo: !inp.plan.apiSpec && !!fromRepo, ran: false, note: found.note } satisfies Partial<ContractResult> & { given: boolean; fromRepo: boolean }, null, 2));
      step(`API contract · not tested: ${found.note}`, inp.plan.apiSpec ? "warn" : "info");
      return;
    }
    const calls = net.filter((n) => n.type === "xhr" || n.type === "fetch").map((n) => ({ method: n.method, url: n.url, status: n.status, contentType: n.responseHeaders?.["content-type"] ?? n.mime, body: n.responseBody }));
    const r = evaluateContract(found.spec, found.source, calls, site, backend());
    await probeAuth(r, calls, site, { spec: found.spec, max: 20, also: backend() });
    writeSteady(path.join(inp.outDir, "contract.json"), JSON.stringify({ ...r, given: !!inp.plan.apiSpec, fromRepo: !inp.plan.apiSpec && !!fromRepo }, null, 2));
    const failed = r.results.filter((x) => x.assertions.some((a) => a.status === "FAILED"));
    step(`API contract · ${found.spec.title}${found.spec.version ? ` ${found.spec.version}` : ""} (${found.source}): ${r.note}; ${failed.length} operation(s) break the contract${r.undocumented.length ? `; ${r.undocumented.length} called endpoint(s) are not documented` : ""}`, failed.length ? "warn" : "pass");
  }
  return { testRepoRoutes, runPullRequest, runContract };
}

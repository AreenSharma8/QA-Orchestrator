import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";
import { impactOf, type Impact } from "@qa/core/impact.ts";

/**
 * API & backend module: the pull request named in the setup (a GitHub link). Its changed files are read from GitHub and
 * matched to the pages this run opened and the API endpoints the site called (core/impact.ts): each affected endpoint
 * is reported with what this run saw (calls, failures, slowest time). Read-only: nothing is posted to GitHub.
 * The run tests the URL it was given; to test the PR's own build, give its preview deployment as the run's URL.
 */
export interface PullRequestRef { url: string }
export interface PrEndpoint { name: string; method: string; path: string; calls: number; failed: number; worstStatus: number; p95Ms: number; slowestMs: number }
export interface PrResult {
  url: string; ran: boolean; note: string;
  title?: string; state?: string; author?: string; base?: string; head?: string; changedFiles?: number;
  impact?: Pick<Impact, "full" | "reasons" | "routes" | "api"> & { files: { file: string; effect: string; why: string }[] };
  endpoints?: PrEndpoint[];
}
interface Call { method: string; url: string; status: number; ms: number }

/** "https://github.com/owner/repo/pull/12" → its parts; anything else is refused. */
export function parsePrUrl(u: string): { owner: string; repo: string; number: number } | undefined {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(u.trim());
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : undefined;
}

/** The site's API endpoints as this run saw them: one per method and path (ids and long numbers folded to :id). */
export function endpointsOf(calls: Call[]): (PrEndpoint & { key: string })[] {
  const by = new Map<string, Call[]>();
  for (const c of calls) {
    let p: string; try { p = new URL(c.url).pathname; } catch { continue; }
    p = p.replace(/\/(\d{2,}|[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{24})(?=\/|$)/gi, "/:id");
    const key = `${c.method} ${p}`; (by.get(key) ?? by.set(key, []).get(key)!).push(c);
  }
  return [...by.entries()].map(([key, cs]) => {
    const ms = cs.map((c) => c.ms ?? 0).sort((a, b) => a - b), [method, p] = key.split(" ");
    return { key, name: key, method, path: p, calls: cs.length, failed: cs.filter((c) => c.status >= 400 || c.status === 0).length, worstStatus: Math.max(...cs.map((c) => c.status)),
      p95Ms: Math.round(ms[Math.min(ms.length - 1, Math.ceil(ms.length * 0.95) - 1)] ?? 0), slowestMs: Math.round(ms[ms.length - 1] ?? 0) };
  });
}

async function gh(url: string, token?: string): Promise<{ status: number; body: unknown; next?: string }> {
  const r = await fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": "qa-orchestrator", "x-github-api-version": "2022-11-28", ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(20_000) });
  const next = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
  return { status: r.status, body: await r.json().catch(() => undefined), next };
}

export async function checkPullRequest(pr: PullRequestRef, o: { outDir: string; pages: string[]; calls: Call[]; step: (text: string, status?: "info" | "pass" | "warn" | "fail") => void; token?: string; fetchFiles?: (ref: { owner: string; repo: string; number: number }) => Promise<{ meta: Record<string, unknown>; files: string[] }> }): Promise<PrResult> {
  const save = (r: PrResult) => { writeSteady(path.join(o.outDir, "pr.json"), JSON.stringify(r, null, 2)); return r; };
  const ref = parsePrUrl(pr.url);
  if (!ref) { o.step(`Pull request · not checked: "${pr.url}" is not a GitHub pull request link (https://github.com/owner/repo/pull/123)`, "warn"); return save({ url: pr.url, ran: false, note: "not a GitHub pull request link" }); }
  let meta: Record<string, unknown>, files: string[];
  try {
    if (o.fetchFiles) ({ meta, files } = await o.fetchFiles(ref));
    else {
      const api = `https://api.github.com/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
      const m = await gh(api, o.token);
      if (m.status !== 200) {
        const why = m.status === 404 ? "GitHub says it does not exist or is private (a private repository needs a GitHub token: QA_GITHUB_TOKEN)" : m.status === 403 || m.status === 429 ? "GitHub's rate limit was reached (a GitHub token raises it: QA_GITHUB_TOKEN)" : `GitHub answered ${m.status}`;
        o.step(`Pull request · not checked: ${why}`, "warn"); return save({ url: pr.url, ran: false, note: why });
      }
      meta = m.body as Record<string, unknown>; files = [];
      for (let next: string | undefined = `${api}/files?per_page=100`, n = 0; next && n < 30; n++) { const f = await gh(next, o.token); if (f.status !== 200) break; files.push(...(f.body as { filename: string }[]).map((x) => x.filename)); next = f.next; }
    }
  } catch (e) { const why = `GitHub could not be reached (${(e as Error).message.slice(0, 100)})`; o.step(`Pull request · not checked: ${why}`, "warn"); return save({ url: pr.url, ran: false, note: why }); }

  const routes = [...new Set(o.pages.map((p) => { try { return new URL(p).pathname; } catch { return p; } }))];
  const eps = endpointsOf(o.calls);
  const im = impactOf(files, { routes, workflows: [], api: eps.map((e) => ({ name: e.key, method: e.method as "GET", path: e.path, expectStatus: 200 })) });
  const hit = eps.filter((e) => im.api.includes(e.key)).map(({ key: _k, ...e }) => e);
  const bad = hit.filter((e) => e.failed);
  const m = meta as { title?: string; state?: string; merged?: boolean; user?: { login?: string }; base?: { ref?: string }; head?: { ref?: string } };
  const r: PrResult = { url: pr.url, ran: true, title: m.title, state: m.merged ? "merged" : m.state, author: m.user?.login, base: m.base?.ref, head: m.head?.ref, changedFiles: files.length,
    note: `${files.length} changed file(s): ${im.full ? "at least one is shared by every page, so the whole site is affected" : `${im.routes.length} page(s) and ${im.api.length} API endpoint(s) affected`}; ${hit.length} affected endpoint(s) called in this run, ${bad.length} with failures`,
    impact: { full: im.full, reasons: im.reasons.slice(0, 40), routes: im.routes, api: im.api, files: im.files.slice(0, 300).map((f) => ({ file: f.file, effect: f.effect, why: f.why })) }, endpoints: hit };
  o.step(`Pull request · "${m.title ?? `#${ref.number}`}" (${r.state ?? "unknown state"}): ${r.note}${bad.length ? ` (${bad.map((b) => `${b.method} ${b.path} ${b.worstStatus}`).slice(0, 4).join(", ")})` : ""}`, bad.length ? "warn" : "pass");
  return save(r);
}

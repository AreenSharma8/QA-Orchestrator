import fs from "node:fs";
import os from "node:os";
import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";
import type { Defect, GridCell } from "@qa/core/events.ts";
import type { QaConfig, Scope, VisualViewport } from "@qa/core/types.ts";
import { executeStep, runners, type Isolation } from "./executor.ts";
import { thumbnail, VIEWPORTS, type Cell } from "./runners/visual.ts";
import { compareWithBaselines } from "./visual-baseline.ts";
import { docker } from "./isolation/docker.ts";

/**
 * The cross-browser grid of a web run: the pages the run visited, captured in every chosen browser at every chosen
 * screen size, at the same time. Each cell (one browser x one size) runs in its OWN sandbox: its own container (or a
 * microVM where a KVM host is configured), its own network and egress proxy, its own browser profile and its own
 * output folder, removed when the cell ends. Nothing is shared between cells, so one browser's cookies, cache, crash
 * or slowness cannot change another's result.
 *
 * Each cell checks layout (overflow, clipped text, overlapping controls, broken images), script errors and failed
 * requests. Afterwards the cells are compared: an error that appears in only some browsers is reported as specific
 * to them. Issues become defects of the run, with the cell's screenshot.
 */
/** One request without what changes between calls: the query, numbers and dates. */
const requestKey = (method: string, url: string) => { try { const u = new URL(url); return `${method} ${u.host}${u.pathname.replace(/\d+/g, "#")}`; } catch { return `${method} ${url}`; } };
/**
 * Failures that the test's own environment causes. The main run used a normal Chromium browser: when a request worked there
 * every time, but fails in the grid's Chromium as well, the difference is the grid (its still clock, its sandbox, its
 * network), not the site and not the browser. Server errors (5xx) are always kept, and so is anything only Firefox or
 * WebKit gets wrong. `failed`: each cell's failed requests ("GET url -> HTTP 400" or "GET url (reason)").
 */
export function environmentFailures(failed: { browser: string; requests: string[] }[], main: { method?: string; url: string; status?: number; failure?: string }[]): Set<string> {
  const parse = (x: string) => { const m = /^(\S+) (\S+)(?: -> HTTP (\d+))?/.exec(x); return m ? { key: requestKey(m[1], m[2]), status: Number(m[3] ?? 0) } : undefined; };
  const worked = new Set<string>(), broke = new Set<string>();
  for (const n of main) { const k = requestKey(n.method ?? "GET", n.url); if (n.failure || !n.status || n.status >= 400) broke.add(k); else worked.add(k); }
  const inChromium = new Set(failed.filter((c) => /chrom|edge/i.test(c.browser)).flatMap((c) => c.requests.map((x) => parse(x)?.key)));
  return new Set(failed.flatMap((c) => c.requests).filter((x) => { const p = parse(x); return !!p && p.status < 500 && worked.has(p.key) && !broke.has(p.key) && inChromium.has(p.key); }));
}

export interface GridOptions {
  target: string;                 // the session's site
  pages: string[];                // full URLs the run visited (on-site ones are used)
  outDir: string;                 // the run folder; cells write to grid/<cell>/
  scope: Scope;
  browsers: string[];             // browser targets ("chromium", "firefox", "webkit")
  viewports: VisualViewport[];
  maxPages?: number;
  /** The main run's requests: what failed only in the grid is told apart from what the site gets wrong. */
  mainNetwork?: { method?: string; url: string; status?: number; failure?: string }[];
  concurrency?: number;
  /** Run at most as many browsers at once as fit in the memory there is (each needs about 1.2 GB). */
  fitMemory?: boolean;
  /** Pages per step (default 5): what a step finished is kept when a later one runs out of time. */
  batch?: number;
  isolation?: Isolation;          // forced tier; default: the strongest available
  deadline: number;
  emit: (cell: GridCell) => void;
  isCancelled?: () => Promise<boolean>;
}
export interface GridResult { cells: GridCell[]; defects: Defect[]; isolation: Isolation; note?: string; /** Visited pages beyond the page limit: listed, never silently dropped. */ pagesSkipped: string[]; pagesTotal: number; /** Pages every browser and screen size finished. */ pagesChecked: string[] }

/** The strongest tier this machine has: microVM (KVM host), else hardened Docker, else a local process (not isolated). */
export async function gridTier(forced?: Isolation): Promise<{ tier: Isolation; note?: string }> {
  if (forced) return { tier: forced };
  if ((await runners.microvm.available()).ok) return { tier: "microvm" };
  const d = await runners.docker.available();
  if (d.ok) return { tier: "docker", note: "each cell runs in its own hardened container (no microVM host is configured)" };
  return { tier: "local", note: `Docker is not available (${d.reason}): each cell runs as its own local process with its own browser profile and folder, not in a sandbox` };
}

/**
 * Which visited pages the grid checks within its page limit: the start page, then the core journey pages (sign-in,
 * cart, checkout, account), then one page per URL template (/product/12 and /product/40 are one template), then the
 * rest in visit order. The limit covers the most different layouts instead of four pages of the same kind.
 */
const CORE = /(log-?in|sign-?in|sign-?up|register|cart|basket|checkout|account|profile)/i;
const template = (r: string) => "/" + r.split("/").filter(Boolean).map((s) => (/\d/.test(s) || s.length > 24 ? ":id" : s.toLowerCase())).join("/");
export function pickGridRoutes(routes: string[], max: number): string[] {
  const out: string[] = [], tpl = new Set<string>();
  const take = (r: string) => { if (out.length < max && !out.includes(r)) { out.push(r); tpl.add(template(r)); } };
  if (routes.includes("/")) take("/"); else if (routes[0]) take(routes[0]);
  for (const r of routes) if (CORE.test(r) && !tpl.has(template(r))) take(r);
  for (const r of routes) if (!tpl.has(template(r))) take(r);
  for (const r of routes) take(r);
  return out;
}

/** How many browsers fit at once: the memory of Docker (or this computer), less what its other work needs. */
export const slotsFor = (memoryMb: number, want: number) => Math.max(1, Math.min(want, Math.floor((memoryMb - 700) / 1200)));
async function memoryFor(tier: Isolation): Promise<number> {
  if (tier === "local") return os.freemem() / 1048576 + 700;
  const r = await docker(["info", "--format", "{{.MemTotal}}"], { timeoutMs: 30_000 }).catch(() => undefined), n = Number(r?.out.trim());
  return Number.isFinite(n) && n > 0 ? n / 1048576 : os.totalmem() / 1048576 / 2;
}

const cellId = (b: string, v: string) => `${b.replace(/[^a-z0-9-]+/gi, "-")}-${v}`;
const issueTitle = (c: GridCell, what: string) => `[${c.browser} · ${c.viewport} ${c.width}px] ${what}`;

export async function runGrid(o: GridOptions): Promise<GridResult> {
  const origin = new URL(o.target).origin;
  const routes = [...new Set(o.pages.map((p) => { try { const u = new URL(p, origin); return u.origin === origin ? u.pathname || "/" : undefined; } catch { return undefined; } }).filter((x): x is string => !!x))];
  const all = routes.length ? routes : ["/"], use = pickGridRoutes(all, o.maxPages ?? 4), pagesSkipped = all.filter((r) => !use.includes(r));
  const chosen = await gridTier(o.isolation);
  let tier = chosen.tier; const note = chosen.note;
  const cells: GridCell[] = o.browsers.flatMap((b) => o.viewports.map((v) => ({ id: cellId(b, v), browser: b, viewport: v, width: VIEWPORTS[v].width, height: VIEWPORTS[v].height, status: "queued" as const, isolation: tier, pages: use.length })));
  cells.forEach((c) => o.emit({ ...c }));
  const raws = new Map<string, Cell[]>();
  const defects: Defect[] = [];
  const update = (c: GridCell, patch: Partial<GridCell>) => { Object.assign(c, patch); o.emit({ ...c }); };
  // Small steps, one round of pages at a time through every browser: time that runs out costs the last pages, not whole browsers.
  const size = Math.max(1, o.batch ?? 5), queue: { c: GridCell; routes: string[]; part: number }[] = [];
  for (let i = 0; i < use.length; i += size) for (const c of cells) queue.push({ c, routes: use.slice(i, i + size), part: i / size });
  const failures = new Map<string, number>(), parts = new Map<string, number>(cells.map((c) => [c.id, Math.ceil(use.length / size)]));
  const want = Math.max(1, Math.min(o.concurrency ?? 3, cells.length)), slots = o.fitMemory ? slotsFor(await memoryFor(tier), want) : want;
  const tooLate = () => Date.now() > o.deadline - 45_000;

  const work = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const { c, routes: some, part } = job;
      if ((failures.get(c.id) ?? 0) >= 3) continue; // this browser does not work here: the others get the time
      const cancelled = await o.isCancelled?.();
      if (tooLate() || cancelled) { if (!c.pagesDone && c.status !== "error") c.error = cancelled ? "the run was cancelled" : "the run's time limit was reached"; continue; }
      const sub = part ? `p${part}` : "", dir = path.join(o.outDir, "grid", c.id, sub); fs.mkdirSync(dir, { recursive: true });
      if (c.status === "queued") update(c, { status: "starting" });
      const t0 = Date.now();
      const cfg: QaConfig = { name: "grid", baseUrl: origin, routes: some, workflows: [], api: [], visual: { routes: some, targets: [c.browser], viewports: [c.viewport], fullPage: true } };
      const timeout = Math.max(40, Math.min(60 + 45 * some.length, Math.floor((o.deadline - Date.now()) / 1000) - 5));
      update(c, { status: "running" });
      const run = (iso: Isolation, attempt: number) => executeStep({ step: { id: c.id, tool: "visual_grid", args: {}, rationale: "cross-browser grid", timeout_s: timeout }, cfg, scope: o.scope, runDir: dir, isolation: iso,
        limits: { memoryMb: 900, cpus: 1.5, pids: 256 }, sandboxName: `grid-${path.basename(o.outDir)}-${c.id}${sub ? `-${sub}` : ""}${attempt > 1 ? "-r2" : ""}`.slice(0, 60) });
      let res = await run(c.isolation ?? tier, 1);
      // If the sandbox could not start because Docker stopped answering, this step and the ones still waiting run as
      // separate local processes instead (labelled), so the grid still delivers.
      if (res.error && !tooLate() && /could not start|did not answer|unavailable|egress proxy/i.test(res.error)) {
        if (tier !== "local" && !(await runners.docker.available()).ok) { tier = "local"; for (const x of cells) update(x, { isolation: "local" }); }
        await new Promise((r) => setTimeout(r, 3000));
        res = await run(c.isolation ?? tier, 2);
      }
      const ms = (c.ms ?? 0) + Date.now() - t0;
      if (res.error) {
        failures.set(c.id, (failures.get(c.id) ?? 0) + 1);
        update(c, { error: res.error.split("\n")[0].slice(0, 200), ms, sandbox: res.sandbox?.id });
        // Too much for one step: the same pages in two halves, before anything else.
        const n = parts.get(c.id)!, half = Math.ceil(some.length / 2);
        if (some.length > 1) { queue.unshift({ c, routes: some.slice(0, half), part: n }, { c, routes: some.slice(half), part: n + 1 }); parts.set(c.id, n + 2); }
        else if ((failures.get(c.id) ?? 0) < 3) { queue.push({ c, routes: some, part: n }); parts.set(c.id, n + 1); }
        continue;
      }
      failures.set(c.id, 0);
      let raw: { cells: Cell[] } = { cells: [] };
      try { raw = JSON.parse(fs.readFileSync(path.join(dir, "evidence", "visual", "raw.json"), "utf8")); } catch {}
      for (const x of raw.cells) if (x.current) x.current = path.join(sub, x.current);
      raws.set(c.id, [...(raws.get(c.id) ?? []), ...raw.cells]);
      const first = raws.get(c.id)!.find((x) => x.current);
      const shotRel = first?.current ? path.join("grid", c.id, first.current).split(path.sep).join("/") : undefined;
      // layout findings of this cell (console and network are compared across cells below)
      const own = res.findings.filter((f) => !/^visual:(console|network|style|pixel):/.test(f.test_name));
      for (const f of own) defects.push({ id: `grid-${c.id}-${defects.length + 1}`, kind: "ui_error", title: issueTitle(c, f.summary.replace(/^.* at \w+ \(\d+px\): /, "")), detail: `${f.actual}\nExpected: ${f.expected}`, url: new URL((f.location as { url?: string }).url ?? f.location.route ?? "/", origin).toString(), at: new Date().toISOString(), screenshot: f.evidence_refs[0] ? path.join("grid", c.id, sub, f.evidence_refs[0]).split(path.sep).join("/") : undefined, source: "rules", step: "Cross-browser grid" });
      update(c, { ms, sandbox: res.sandbox?.id, error: undefined, version: res.tool_version.replace(/^playwright \/ /, ""), shot: shotRel, thumb: c.thumb ?? (first?.current ? thumbnail(path.join(o.outDir, "grid", c.id, first.current), 200, 260) : undefined),
        pagesDone: raws.get(c.id)!.filter((x) => !x.error).length, issues: (c.issues ?? 0) + own.length, titles: [...(c.titles ?? []), ...own.map((f) => f.summary.replace(/^.*\): /, ""))].slice(0, 3) });
    }
  };
  await Promise.all(Array.from({ length: slots }, work));
  for (const c of cells) update(c, c.pagesDone ? { status: "done", error: c.pagesDone < use.length ? `time ran out after ${c.pagesDone} of ${use.length} page(s)` : undefined } : { status: c.error && !/time limit|cancelled/.test(c.error) ? "error" : "skipped" });
  // A page that did not open in a browser gave no answer: it is not "checked", and nothing is said about it.
  const pagesChecked = use.filter((r) => cells.every((c) => raws.get(c.id)?.some((x) => x.route === r && !x.error)));

  const leftOut = new Set<string>();
  // Across cells: script errors and failed requests seen in some browsers but not in others at the same size.
  for (const v of o.viewports) for (const route of use) {
    const group = cells.filter((c) => c.viewport === v && raws.has(c.id)).map((c) => ({ c, r: raws.get(c.id)!.find((x) => x.route === route) })).filter((x): x is { c: GridCell; r: Cell } => !!x.r && !x.r.error);
    const ours = environmentFailures(group.map((x) => ({ browser: x.c.browser, requests: x.r.failedRequests })), o.mainNetwork ?? []);
    for (const x of ours) leftOut.add(x);
    for (const { c, r } of group) {
      const others = group.filter((g) => g.c !== c);
      const mk = (kind: Defect["kind"], items: string[], label: string) => {
        if (!items.length) return;
        const where = others.length && items.every((e) => !others.some((g) => (kind === "console_error" ? g.r.consoleErrors : g.r.failedRequests).includes(e))) ? ` (only in ${c.browser})` : "";
        // The screenshot of THIS route in this cell (not the cell's first page).
        const shot = r.current ? path.join("grid", c.id, r.current).split(path.sep).join("/") : c.shot;
        defects.push({ id: `grid-${c.id}-${defects.length + 1}`, kind, title: issueTitle(c, `${items.length} ${label} on ${route}${where}`), detail: items.slice(0, 5).join("\n"), url: new URL(route, origin).toString(), at: new Date().toISOString(), screenshot: shot, source: "rules", step: "Cross-browser grid" });
        c.issues = (c.issues ?? 0) + 1; c.titles = [...(c.titles ?? []), `${items.length} ${label}${where}`].slice(0, 3);
      };
      // A request the test's own scope blocked is not the site's fault, nor are the errors it causes (CORS, "failed
      // to fetch"): those are left out, so the defects show only what the site itself got wrong.
      const BLOCKED = /ERR_BLOCKED_BY_CLIENT|Blocked by Web Inspector|NS_ERROR_(?:ABORT|FAILURE)|blockedbyclient/i;
      const blockedHosts = new Set(r.failedRequests.filter((x) => BLOCKED.test(x)).map((x) => { try { return new URL(x.split(" ")[1] ?? "").hostname; } catch { return ""; } }).filter(Boolean));
      const causedByBlock = (e: string) => [...blockedHosts].some((h) => e.includes(h)) || (blockedHosts.size > 0 && /^(fe|failed to fetch|load failed|networkerror|typeerror: (failed to fetch|load failed|networkerror))/i.test(e.trim()));
      mk("console_error", [...new Set(r.consoleErrors)].filter((e) => !causedByBlock(e) && !(r.failedRequests.length && r.failedRequests.every((x) => ours.has(x) || BLOCKED.test(x)) && /^Failed to load resource/i.test(e))), "console error(s)");
      mk("request_failed", [...new Set(r.failedRequests)].filter((e) => !BLOCKED.test(e) && !ours.has(e)), "failed request(s)");
    }
  }
  for (const c of cells) if (c.status === "done") o.emit({ ...c });
  // Each capture against the site's approved baseline (visual-baseline.json); a run with nothing approved yet sets none.
  try { compareWithBaselines(o.outDir, new URL(o.target).hostname, [...raws.entries()].flatMap(([cell, rs]) => rs.filter((r) => r.current).map((r) => ({ cell, route: r.route, current: path.join("grid", cell, r.current!).split(path.sep).join("/") })))); } catch { /* baselines are optional */ }
  writeSteady(path.join(o.outDir, "grid.json"), JSON.stringify({ isolation: tier, note, pages: use, pagesChecked, atOnce: slots, ...(leftOut.size ? { environmentFailures: [...leftOut].slice(0, 50) } : {}), pagesSkipped, pagesTotal: all.length, cells: cells.map(({ thumb: _t, ...c }) => c) }, null, 2));
  return { cells, defects, isolation: tier, note, pagesSkipped, pagesTotal: all.length, pagesChecked };
}

import fs from "node:fs";
import path from "node:path";
import type { Defect, GridCell } from "@qa/core/events.ts";
import type { QaConfig, Scope, VisualViewport } from "@qa/core/types.ts";
import { executeStep, runners, type Isolation } from "./executor.ts";
import { thumbnail, VIEWPORTS, type Cell } from "./runners/visual.ts";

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
export interface GridOptions {
  target: string;                 // the session's site
  pages: string[];                // full URLs the run visited (on-site ones are used)
  outDir: string;                 // the run folder; cells write to grid/<cell>/
  scope: Scope;
  browsers: string[];             // browser targets ("chromium", "firefox", "webkit")
  viewports: VisualViewport[];
  maxPages?: number;
  concurrency?: number;
  isolation?: Isolation;          // forced tier; default: the strongest available
  deadline: number;
  emit: (cell: GridCell) => void;
  isCancelled?: () => Promise<boolean>;
}
export interface GridResult { cells: GridCell[]; defects: Defect[]; isolation: Isolation; note?: string }

/** The strongest tier this machine has: microVM (KVM host), else hardened Docker, else a local process (not isolated). */
export async function gridTier(forced?: Isolation): Promise<{ tier: Isolation; note?: string }> {
  if (forced) return { tier: forced };
  if ((await runners.microvm.available()).ok) return { tier: "microvm" };
  const d = await runners.docker.available();
  if (d.ok) return { tier: "docker", note: "each cell runs in its own hardened container (no microVM host is configured)" };
  return { tier: "local", note: `Docker is not available (${d.reason}): each cell runs as its own local process with its own browser profile and folder, not in a sandbox` };
}

const cellId = (b: string, v: string) => `${b.replace(/[^a-z0-9-]+/gi, "-")}-${v}`;
const issueTitle = (c: GridCell, what: string) => `[${c.browser} · ${c.viewport} ${c.width}px] ${what}`;

export async function runGrid(o: GridOptions): Promise<GridResult> {
  const origin = new URL(o.target).origin;
  const routes = [...new Set(o.pages.map((p) => { try { const u = new URL(p, origin); return u.origin === origin ? u.pathname || "/" : undefined; } catch { return undefined; } }).filter((x): x is string => !!x))];
  const use = (routes.length ? routes : ["/"]).slice(0, o.maxPages ?? 4);
  const chosen = await gridTier(o.isolation);
  let tier = chosen.tier; const note = chosen.note;
  const cells: GridCell[] = o.browsers.flatMap((b) => o.viewports.map((v) => ({ id: cellId(b, v), browser: b, viewport: v, width: VIEWPORTS[v].width, height: VIEWPORTS[v].height, status: "queued" as const, isolation: tier, pages: use.length })));
  cells.forEach((c) => o.emit({ ...c }));
  const raws = new Map<string, Cell[]>();
  const defects: Defect[] = [];
  const queue = [...cells];
  const update = (c: GridCell, patch: Partial<GridCell>) => { Object.assign(c, patch); o.emit({ ...c }); };

  const work = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      if (Date.now() > o.deadline - 20_000 || (await o.isCancelled?.())) { update(c, { status: "skipped", error: Date.now() > o.deadline - 20_000 ? "the run's time limit was reached" : "the run was cancelled" }); continue; }
      const dir = path.join(o.outDir, "grid", c.id); fs.mkdirSync(dir, { recursive: true });
      update(c, { status: "starting" });
      const t0 = Date.now();
      const cfg: QaConfig = { name: "grid", baseUrl: origin, routes: use, workflows: [], api: [], visual: { routes: use, targets: [c.browser], viewports: [c.viewport], fullPage: true } };
      const timeout = Math.max(60, Math.min(300, Math.floor((o.deadline - Date.now()) / 1000) - 15));
      update(c, { status: "running" });
      const cell = c;
      const run = (iso: Isolation, attempt: number) => executeStep({ step: { id: cell.id, tool: "visual_grid", args: {}, rationale: "cross-browser grid", timeout_s: timeout }, cfg, scope: o.scope, runDir: dir, isolation: iso,
        limits: { memoryMb: 900, cpus: 1.5, pids: 256 }, sandboxName: `grid-${path.basename(o.outDir)}-${cell.id}${attempt > 1 ? "-r2" : ""}`.slice(0, 60) });
      let res = await run(cell.isolation ?? tier, 1);
      // A cell that failed is tried once more. If its sandbox could not start because Docker stopped answering, this
      // cell and the ones still waiting run as separate local processes instead (labelled), so the grid still delivers.
      if (res.error && Date.now() < o.deadline - 60_000) {
        const sandboxDown = /could not start|did not answer|unavailable|egress proxy/i.test(res.error);
        if (sandboxDown && tier !== "local" && !(await runners.docker.available()).ok) { tier = "local"; for (const x of cells) if (x.status === "queued") update(x, { isolation: "local" }); }
        update(cell, { status: "starting", isolation: sandboxDown ? tier : cell.isolation, error: undefined });
        await new Promise((r) => setTimeout(r, 3000));
        update(cell, { status: "running" });
        res = await run(sandboxDown ? tier : (cell.isolation ?? tier), 2);
      }
      const ms = Date.now() - t0;
      if (res.error) { update(c, { status: "error", error: res.error.split("\n")[0].slice(0, 200), ms, sandbox: res.sandbox?.id }); continue; }
      let raw: { cells: Cell[] } = { cells: [] };
      try { raw = JSON.parse(fs.readFileSync(path.join(dir, "evidence", "visual", "raw.json"), "utf8")); } catch {}
      raws.set(c.id, raw.cells);
      const first = raw.cells.find((x) => x.current);
      const shotRel = first?.current ? path.join("grid", c.id, first.current).split(path.sep).join("/") : undefined;
      // layout findings of this cell (console and network are compared across cells below)
      const own = res.findings.filter((f) => !/^visual:(console|network|style|pixel):/.test(f.test_name));
      for (const f of own) defects.push({ id: `grid-${c.id}-${defects.length + 1}`, kind: "ui_error", title: issueTitle(c, f.summary.replace(/^.* at \w+ \(\d+px\): /, "")), detail: `${f.actual}\nExpected: ${f.expected}`, url: new URL((f.location as { url?: string }).url ?? f.location.route ?? "/", origin).toString(), at: new Date().toISOString(), screenshot: f.evidence_refs[0] ? path.join("grid", c.id, f.evidence_refs[0]).split(path.sep).join("/") : shotRel, source: "rules", step: "Cross-browser grid" });
      update(c, { status: "done", ms, sandbox: res.sandbox?.id, version: res.tool_version.replace(/^playwright \/ /, ""), shot: shotRel, thumb: first?.current ? thumbnail(path.join(dir, first.current), 200, 260) : undefined, issues: own.length, titles: own.slice(0, 3).map((f) => f.summary.replace(/^.*\): /, "")) });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency ?? 3, cells.length)) }, work));

  // Across cells: script errors and failed requests seen in some browsers but not in others at the same size.
  for (const v of o.viewports) for (const route of use) {
    const group = cells.filter((c) => c.viewport === v && raws.has(c.id)).map((c) => ({ c, r: raws.get(c.id)!.find((x) => x.route === route) })).filter((x): x is { c: GridCell; r: Cell } => !!x.r);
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
      mk("console_error", [...new Set(r.consoleErrors)].filter((e) => !causedByBlock(e)), "console error(s)");
      mk("request_failed", [...new Set(r.failedRequests)].filter((e) => !BLOCKED.test(e)), "failed request(s)");
    }
  }
  for (const c of cells) if (c.status === "done") o.emit({ ...c });
  fs.writeFileSync(path.join(o.outDir, "grid.json"), JSON.stringify({ isolation: tier, note, pages: use, cells: cells.map(({ thumb: _t, ...c }) => c) }, null, 2));
  return { cells, defects, isolation: tier, note };
}

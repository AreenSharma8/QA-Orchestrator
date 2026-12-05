import type { ImpactConfig, QaConfig } from "./types.ts";

/**
 * Pull-request scoping (Phase 8): which routes, workflows and API checks a set of changed files can affect.
 *
 * Each changed file is decided in this order, and the reason is kept:
 * 1. an explicit rule in the config's `impact.rules` (glob → routes / workflows / api, or full);
 * 2. ignored: docs, tests, markdown, CI files (they never change the running site);
 * 3. shared: the server, layouts, global styles, lockfiles and configs: every page uses them, so everything runs;
 * 4. name match: the file's name or folders name a route ("cart.html" → /cart), a workflow or an API path;
 * 5. anything else: everything runs. Missing a regression costs more than a longer run, so unknown means full.
 */
export interface FileImpact { file: string; effect: "ignored" | "targets" | "full"; why: string; routes: string[]; workflows: string[]; api: string[] }
export interface Impact { changed: string[]; full: boolean; reasons: string[]; routes: string[]; workflows: string[]; api: string[]; files: FileImpact[] }

export const DEFAULT_IGNORE = ["**/*.md", "docs/**", "**/docs/**", "test/**", "tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", ".github/**", "**/.gitignore", "**/LICENSE*", "visual-baselines/**", "**/visual-baselines/**", "**/catalog/**"];
export const DEFAULT_SHARED = ["**/server.*", "**/app.*", "**/main.*", "**/index.js", "**/index.ts", "**/layout.*", "**/_app.*", "**/_document.*", "**/*.css", "**/*.scss", "**/package.json", "**/package-lock.json", "**/yarn.lock", "**/pnpm-lock.yaml", "**/*common*", "**/*shared*", "**/global*", "**/util*/**", "**/lib/**", "**/*.config.*", "**/.env*", "**/Dockerfile"];

/** Glob to RegExp: ** spans folders, * stays in one, ? is one character. Paths use forward slashes. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") { re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*"; i += glob[i + 2] === "/" ? 2 : 1; }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}
const matches = (file: string, globs: string[]) => globs.some((g) => globToRegExp(g).test(file));

const STOP = new Set(["src", "app", "apps", "public", "static", "assets", "pages", "page", "views", "view", "components", "component", "routes", "route", "api", "html", "js", "ts", "tsx", "jsx", "mjs", "cjs", "vue", "svelte", "css", "json", "the", "and", "with", "shows", "show", "submit", "form", "demo", "test"]);
/** Words in a path or name, singular, without file extensions or noise ("routes/OrderHistory.tsx" → order, history). */
export function tokens(s: string): string[] {
  return [...new Set(s.replace(/\.[a-z0-9]+$/i, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/)
    .map((t) => (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t)).filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t)))];
}
/** "/" is the home page: files called home or index belong to it. */
const routeTokens = (r: string) => (r === "/" ? ["home", "index", "landing"] : tokens(r));

export function impactOf(changed: string[], cfg: Pick<QaConfig, "routes" | "workflows" | "api" | "visual" | "impact">): Impact {
  const ic: ImpactConfig = cfg.impact ?? {};
  const routes = [...new Set([...cfg.routes, ...(cfg.visual?.routes ?? [])])];
  const ignore = [...DEFAULT_IGNORE, ...(ic.ignore ?? [])], shared = [...DEFAULT_SHARED, ...(ic.shared ?? [])];
  const wfTokens = cfg.workflows.map((w) => ({ name: w.name, toks: new Set([...tokens(w.name), ...w.steps.flatMap((s) => ("url" in s && typeof s.url === "string" ? routeTokens(new URL(s.url, "http://x").pathname) : []))]) }));
  const files: FileImpact[] = changed.map((raw) => {
    const file = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    const none = { routes: [] as string[], workflows: [] as string[], api: [] as string[] };
    const rule = (ic.rules ?? []).find((r) => globToRegExp(r.files).test(file));
    if (rule) return rule.full ? { file, effect: "full", why: rule.why ?? `rule ${rule.files}: runs everything`, ...none }
      : { file, effect: "targets", why: rule.why ?? `rule ${rule.files}`, routes: rule.routes ?? [], workflows: rule.workflows ?? [], api: rule.api ?? [] };
    if (matches(file, ignore)) return { file, effect: "ignored", why: "documentation, tests or CI: not part of the running site", ...none };
    if (matches(file, shared)) return { file, effect: "full", why: "shared by every page (server, layout, styles, dependencies or config)", ...none };
    const ft = new Set(tokens(file));
    const hit = (ts: string[]) => ts.some((t) => ft.has(t));
    const r = routes.filter((x) => hit(routeTokens(x)));
    const w = wfTokens.filter((x) => [...x.toks].some((t) => ft.has(t))).map((x) => x.name);
    const a = cfg.api.filter((x) => hit(tokens(x.path)) || hit(tokens(x.name))).map((x) => x.name);
    if (r.length || w.length || a.length) return { file, effect: "targets", why: `its name matches ${[...r.map((x) => `route ${x}`), ...w.map((x) => `workflow "${x}"`), ...a.map((x) => `API check "${x}"`)].join(", ")}`, routes: r, workflows: w, api: a };
    return { file, effect: "full", why: "no route, workflow or API check matches it, so everything runs to be safe", ...none };
  });
  const full = files.some((f) => f.effect === "full");
  const pick = (k: "routes" | "workflows" | "api") => [...new Set(files.flatMap((f) => f[k]))];
  const reasons = full ? files.filter((f) => f.effect === "full").map((f) => `${f.file}: ${f.why}`) : files.filter((f) => f.effect === "targets").map((f) => `${f.file}: ${f.why}`);
  return { changed: files.map((f) => f.file), full, reasons, routes: full ? routes : pick("routes"), workflows: full ? cfg.workflows.map((w) => w.name) : pick("workflows"), api: full ? cfg.api.map((x) => x.name) : pick("api"), files };
}

/** The config narrowed to what the change can affect (everything when the impact is full). */
export function scopeConfig<T extends Pick<QaConfig, "routes" | "workflows" | "api" | "visual">>(cfg: T, im: Impact): T {
  if (im.full) return cfg;
  const routes = cfg.routes.filter((r) => im.routes.includes(r));
  const visualRoutes = (cfg.visual?.routes ?? cfg.routes).filter((r) => im.routes.includes(r));
  return { ...cfg, routes, workflows: cfg.workflows.filter((w) => im.workflows.includes(w.name)), api: cfg.api.filter((a) => im.api.includes(a.name)),
    visual: cfg.visual && visualRoutes.length ? { ...cfg.visual, routes: visualRoutes } : undefined };
}
export const nothingToTest = (cfg: Pick<QaConfig, "routes" | "workflows" | "api" | "visual">) => !cfg.routes.length && !cfg.workflows.length && !cfg.api.length && !cfg.visual;

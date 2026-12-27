import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";

/**
 * Code checks from the site's GitHub repository (read-only; nothing is written to GitHub):
 *  - dependencies: the exact versions in package-lock.json and requirements.txt, looked up in the OSV vulnerability
 *    database (osv.dev), each with the version that fixes it;
 *  - secrets: well-known key formats (AWS, GitHub, Stripe live, Slack, Google API, private keys) in the code, shown
 *    masked with the file and line;
 *  - API routes the code defines (Next.js route handlers and pages/api, Express / Fastify / Hono-style handlers) and
 *    any OpenAPI file in the repository: the API module requests each parameter-free route once with a plain GET.
 * Private repositories need a GitHub token (QA_GITHUB_TOKEN).
 */
export interface RepoRef { owner: string; repo: string; branch?: string }
export interface RepoVuln { pkg: string; version: string; ecosystem: string; id: string; summary: string; severity: "High" | "Medium" | "Low"; /** The advisory says critical. */ critical?: boolean; fixed?: string; file: string;
  /** Only for development (a dev dependency, or an example, benchmark or test project): not part of what runs for visitors. */ dev?: boolean; /** Listed in that project's own package.json. */ direct?: boolean }
export interface RepoSecret { kind: string; file: string; line: number; masked: string }
export interface RepoRoute { method: string; path: string; file: string; params: boolean }
export interface RepoResult {
  url: string; ran: boolean; note: string; branch?: string; files?: number; scanned?: number; truncated?: boolean;
  dependencies?: { manifests: string[]; packages: number; vulns: RepoVuln[] };
  secrets?: RepoSecret[]; routes?: RepoRoute[]; openapi?: string[];
}

export function parseRepoUrl(u: string): RepoRef | undefined {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([^?#]+))?\/?(?:[?#].*)?$/i.exec(u.trim());
  return m ? { owner: m[1], repo: m[2], branch: m[3] } : undefined;
}

// ---------- secrets ----------
const SECRET_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: "AWS access key", re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "GitHub token", re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/ },
  { kind: "Stripe live secret key", re: /\b(sk|rk)_live_[A-Za-z0-9]{20,}\b/ },
  { kind: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "Private key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { kind: "OpenAI / Anthropic API key", re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}\b/ },
];
const mask = (s: string) => (s.length <= 8 ? "****" : `${s.slice(0, 4)}…${s.slice(-2)} (${s.length} characters)`);
/** Secrets in one file's text: kind, line, masked value (the value itself is never stored). */
export function findSecrets(file: string, text: string): RepoSecret[] {
  if (/(^|\/)(test|tests|__tests__|fixtures?|examples?)\//i.test(file) || /\.(test|spec)\.\w+$|\.example$|\.sample$|\.md$/i.test(file)) return [];
  const out: RepoSecret[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    for (const p of SECRET_PATTERNS) { const m = p.re.exec(line); if (m && !/example|placeholder|your[_-]?key|xxxx/i.test(line)) out.push({ kind: p.kind, file, line: i + 1, masked: mask(m[0]) }); }
  });
  return out;
}

// ---------- routes ----------
/** Next.js: app/(group)/api/users/[id]/route.ts → /api/users/:id; pages/api/x.ts → /api/x. */
export function nextRouteOf(file: string): string | undefined {
  const f = file.replace(/\\/g, "/");
  const app = /(?:^|\/)app\/(.*?)\/?route\.(?:t|j)sx?$/.exec(f);
  const pages = /(?:^|\/)pages\/(api\/.*?)\.(?:t|j)sx?$/.exec(f);
  const rel = app ? app[1] : pages ? pages[1].replace(/\/index$/, "") : undefined;
  if (rel === undefined) return undefined;
  const segs = rel.split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@")).map((s) => s.replace(/^\[\[?\.{0,3}(.+?)\]?\]$/, ":$1"));
  return `/${segs.join("/")}`;
}
/** Express / Fastify / Hono / Koa-router style: app.get("/api/x", …), router.post('/y', …). */
export function codeRoutes(file: string, text: string): RepoRoute[] {
  const out: RepoRoute[] = [];
  const next = nextRouteOf(file);
  if (next) {
    const methods = [...text.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]);
    for (const method of methods.length ? methods : /pages\/api\//.test(file) ? ["GET"] : []) out.push({ method, path: next, file, params: next.includes(":") });
  }
  for (const m of text.matchAll(/\b(?:app|router|server|api|route[rs]?|fastify|hono)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*["'`](\/[^"'`\s]*)["'`]/gi)) {
    const p = m[2].replace(/\{(\w+)\}/g, ":$1");
    out.push({ method: m[1].toUpperCase(), path: p, file, params: /[:*]/.test(p) });
  }
  return out;
}

// ---------- dependencies ----------
/** Projects in a repository that never run for visitors. */
const SIDE_PROJECT = /(^|\/)(examples?|samples?|demos?|benchmarks?|fixtures?|tests?|__tests__|e2e|playgrounds?)\//i;
/** package-lock.json (v1, v2, v3): every installed package with its exact version, and whether only development uses it. */
export function lockPackages(text: string): { name: string; version: string; dev: boolean; direct?: boolean }[] {
  type P = { version?: string; name?: string; dev?: boolean; devOptional?: boolean; link?: boolean; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
  let j: { packages?: Record<string, P>; dependencies?: Record<string, P> };
  try { j = JSON.parse(text); } catch { return []; }
  const out = new Map<string, { name: string; version: string; dev: boolean; direct?: boolean }>(), root = j.packages?.[""], lists = !!(root?.dependencies || root?.devDependencies);
  const add = (name: string, v: P) => { const k = `${name}@${v.version}`, was = out.get(k), dev = !!(v.dev || v.devOptional);
    out.set(k, { name, version: v.version!, dev: was ? was.dev && dev : dev, ...(lists ? { direct: !!root!.dependencies?.[name] } : {}) }); };
  for (const [k, v] of Object.entries(j.packages ?? {})) { const name = v.name ?? k.replace(/^.*node_modules\//, ""); if (k && name && v.version && !v.link) add(name, v); }
  if (!j.packages) for (const [name, v] of Object.entries(j.dependencies ?? {})) if (v.version) add(name, v);
  return [...out.values()];
}
/** requirements.txt: only pinned versions (name==1.2.3) can be looked up exactly. */
export function pinnedPython(text: string): { name: string; version: string }[] {
  return [...text.matchAll(/^\s*([A-Za-z0-9_.-]+)\s*==\s*([0-9][^\s;#]*)/gm)].map((m) => ({ name: m[1], version: m[2] }));
}
const sevOf = (v: { database_specific?: { severity?: string }; severity?: { score?: string }[] }): RepoVuln["severity"] => {
  const s = (v.database_specific?.severity ?? "").toUpperCase();
  return s === "CRITICAL" || s === "HIGH" ? "High" : s === "LOW" ? "Low" : "Medium";
};

async function gh(url: string, token?: string, raw = false): Promise<Response> {
  return fetch(url, { headers: { "user-agent": "qa-orchestrator", ...(raw ? {} : { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }), ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(20_000) });
}

export async function checkRepo(url: string, o: { outDir: string; token?: string; maxFiles?: number; say?: (s: string) => void;
  /** tests: the repository as { path: text } instead of GitHub, and OSV answers */ files?: Record<string, string>; osv?: (q: { name: string; version: string; ecosystem: string }[]) => Promise<(Omit<RepoVuln, "pkg" | "version" | "ecosystem" | "file">[])[]> }): Promise<RepoResult> {
  const save = (r: RepoResult) => { writeSteady(path.join(o.outDir, "repo.json"), JSON.stringify(r, null, 2)); return r; };
  const ref = parseRepoUrl(url);
  if (!ref) return save({ url, ran: false, note: "not a GitHub repository link (https://github.com/owner/repo)" });
  let branch = ref.branch, list: string[], read: (p: string) => Promise<string | undefined>, truncated = false;
  if (o.files) { list = Object.keys(o.files); read = async (p) => o.files![p]; branch ??= "main"; }
  else {
    try {
      const meta = await gh(`https://api.github.com/repos/${ref.owner}/${ref.repo}`, o.token);
      if (meta.status !== 200) return save({ url, ran: false, note: meta.status === 404 ? "GitHub says the repository does not exist or is private (a private repository needs a GitHub token: QA_GITHUB_TOKEN)" : meta.status === 403 || meta.status === 429 ? "GitHub's rate limit was reached (a GitHub token raises it: QA_GITHUB_TOKEN)" : `GitHub answered ${meta.status}` });
      branch ??= ((await meta.json()) as { default_branch?: string }).default_branch ?? "main";
      const tree = await gh(`https://api.github.com/repos/${ref.owner}/${ref.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, o.token);
      if (tree.status !== 200) return save({ url, ran: false, note: `could not list the files of ${branch} (GitHub answered ${tree.status})` });
      const t = (await tree.json()) as { tree: { path: string; type: string; size?: number }[]; truncated?: boolean };
      truncated = !!t.truncated;
      list = t.tree.filter((x) => x.type === "blob" && (x.size ?? 0) < (/(^|\/)package-lock\.json$/.test(x.path) ? 8_000_000 : 400_000)).map((x) => x.path);
      read = async (p) => { const r = await gh(`https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/${encodeURIComponent(branch!)}/${p.split("/").map(encodeURIComponent).join("/")}`, o.token, true).catch(() => undefined); return r?.ok ? r.text() : undefined; };
    } catch (e) { return save({ url, ran: false, note: `GitHub could not be reached (${(e as Error).message.slice(0, 100)})` }); }
  }
  const skip = /(^|\/)(node_modules|dist|build|\.next|out|coverage|vendor|\.git)\//;
  const code = list.filter((p) => !skip.test(p) && !/(^|\/)package-lock\.json$/.test(p) && /\.(m?[jt]sx?|cjs|py|rb|go|php|java|kt|cs|json|ya?ml|env|toml|ini|cfg|conf|properties|sh)$|(^|\/)\.env[^/]*$/i.test(p));
  const routeFiles = code.filter((p) => /\.(m?[jt]sx?|cjs)$/i.test(p) && (nextRouteOf(p) || /(server|app|index|main|routes?|router|api)[^/]*\.(m?[jt]s|cjs)$|\/(routes?|api|controllers?)\//i.test(p)));
  const max = o.maxFiles ?? 400, scan = [...new Set([...routeFiles, ...code])].slice(0, max);
  const secrets: RepoSecret[] = [], routes: RepoRoute[] = [];
  for (let i = 0; i < scan.length; i += 8) {
    await Promise.all(scan.slice(i, i + 8).map(async (p) => {
      const text = await read(p); if (!text) return;
      secrets.push(...findSecrets(p, text));
      if (/\.(m?[jt]sx?|cjs)$/i.test(p)) routes.push(...codeRoutes(p, text));
    }));
  }
  // dependencies (lockfiles outside node_modules)
  const manifests = list.filter((p) => !skip.test(p) && /(^|\/)(package-lock\.json|requirements\.txt)$/.test(p)).slice(0, 10);
  const pkgs: { name: string; version: string; ecosystem: string; file: string; dev?: boolean; direct?: boolean }[] = [], unread: string[] = [];
  for (const m of manifests) { const t = await read(m); if (!t) { unread.push(m); continue; } for (const x of m.endsWith(".json") ? lockPackages(t) : pinnedPython(t)) pkgs.push({ ...x, ecosystem: m.endsWith(".json") ? "npm" : "PyPI", file: m, ...(SIDE_PROJECT.test(m) ? { dev: true } : {}) }); }
  // The same package in several projects counts where it runs for visitors; those are looked up first.
  const uniq = [...new Map([...pkgs].sort((x, y) => Number(!!y.dev) - Number(!!x.dev) || Number(!!x.direct) - Number(!!y.direct)).map((x) => [`${x.ecosystem}:${x.name}@${x.version}`, x])).values()].sort((x, y) => Number(!!x.dev) - Number(!!y.dev));
  const vulns: RepoVuln[] = [];
  try {
    const answers = o.osv ? await o.osv(uniq) : await osvLookup(uniq);
    answers.forEach((list, i) => { for (const v of list) vulns.push({ ...v, pkg: uniq[i].name, version: uniq[i].version, ecosystem: uniq[i].ecosystem, file: uniq[i].file, ...(uniq[i].dev ? { dev: true } : {}), ...(uniq[i].direct !== undefined ? { direct: uniq[i].direct } : {}) }); });
  } catch (e) { o.say?.(`Code · the OSV vulnerability database could not be reached: ${(e as Error).message.slice(0, 100)}`); }
  const dedupRoutes = [...new Map(routes.map((r) => [`${r.method} ${r.path}`, r])).values()];
  const openapi = list.filter((p) => !skip.test(p) && /(^|\/)(openapi|swagger)[^/]*\.(json|ya?ml)$/i.test(p)).map((p) => o.files ? p : `https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/${branch}/${p}`);
  return save({ url, ran: true, branch, files: list.length, scanned: scan.length, truncated,
    note: `${list.length} file(s) on ${branch}, ${scan.length} scanned${truncated ? " (GitHub listed only part of a very large repository)" : ""}: ${uniq.length} exact dependency version(s) checked${unread.length ? ` (could not read ${unread.join(", ")})` : ""}, ${vulns.length} known vulnerabilit${vulns.length === 1 ? "y" : "ies"}; ${secrets.length} possible secret(s); ${dedupRoutes.length} API route(s) found in the code${openapi.length ? `; ${openapi.length} OpenAPI file(s)` : ""}`,
    dependencies: { manifests, packages: uniq.length, vulns }, secrets, routes: dedupRoutes, openapi });
}

/** Is version a later than b? Numbers part by part (10 is later than 9). An advisory lists one fixed version per release line: only later ones help. */
export function laterThan(a: string, b: string): boolean {
  const n = (v: string) => v.replace(/^v/, "").split(/[-+]/)[0].split(".").map((x) => parseInt(x, 10) || 0), x = n(a), y = n(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}
/** OSV batch lookup, then each vulnerability's summary, severity and fixed version (at most 60 detail calls). */
async function osvLookup(q: { name: string; version: string; ecosystem: string }[]): Promise<Omit<RepoVuln, "pkg" | "version" | "ecosystem" | "file">[][]> {
  const out: Omit<RepoVuln, "pkg" | "version" | "ecosystem" | "file">[][] = q.map(() => []);
  const ids: { i: number; id: string }[] = [];
  for (let s = 0; s < q.length; s += 900) {
    const r = await fetch("https://api.osv.dev/v1/querybatch", { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ queries: q.slice(s, s + 900).map((x) => ({ package: { name: x.name, ecosystem: x.ecosystem }, version: x.version })) }) });
    if (!r.ok) throw new Error(`OSV answered ${r.status}`);
    const j = (await r.json()) as { results: { vulns?: { id: string }[] }[] };
    j.results.forEach((res, k) => { for (const v of res.vulns ?? []) ids.push({ i: s + k, id: v.id }); });
  }
  for (const { i, id } of ids.slice(0, 60)) {
    const r = await fetch(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
    const v = r?.ok ? (await r.json()) as { summary?: string; details?: string; database_specific?: { severity?: string }; affected?: { package?: { name?: string }; ranges?: { events?: { fixed?: string }[] }[] }[] } : undefined;
    const fixed = v?.affected?.filter((a) => a.package?.name === q[i].name).flatMap((a) => a.ranges ?? []).flatMap((rg) => rg.events ?? []).map((e) => e.fixed).filter((x): x is string => !!x && laterThan(x, q[i].version)).sort((a, b) => (laterThan(a, b) ? 1 : -1))[0];
    out[i].push({ id, summary: (v?.summary ?? v?.details ?? "").slice(0, 200) || id, severity: v ? sevOf(v) : "Medium", ...(/^critical$/i.test(v?.database_specific?.severity ?? "") ? { critical: true } : {}), fixed });
  }
  for (const { i, id } of ids.slice(60)) out[i].push({ id, summary: id, severity: "Medium" });
  return out;
}

/** The security findings the code checks add to the Security module (security.json), each with its fix. */
export function repoSecurityFindings(r: RepoResult): { risk: "High" | "Medium" | "Low" | "Info"; title: string; where: string[]; description: string; solution: string; source: string; cwe?: string }[] {
  if (!r.ran) return [];
  const all = r.dependencies?.vulns ?? [], byPkg = new Map<string, RepoVuln[]>();
  for (const v of all.filter((x) => !x.dev)) { const k = `${v.pkg}@${v.version}`; (byPkg.get(k) ?? byPkg.set(k, []).get(k)!).push(v); }
  const deps: ReturnType<typeof repoSecurityFindings> = [...byPkg.entries()].map(([k, vs]) => {
    const worst = vs.some((v) => v.severity === "High") ? "High" : vs.some((v) => v.severity === "Medium") ? "Medium" : "Low";
    // An advisory rates the package, not this site, and whether the site is reachable through it was not checked. So only a
    // critical one in a package the site itself uses can hold up a launch; one pulled in by another package is a step lower.
    const inner = vs[0].direct === false, risk = inner ? (worst === "High" ? "Medium" : "Low") : vs[0].direct && worst === "High" && !vs.some((v) => v.critical) ? "Medium" : worst;
    const fixed = vs.map((v) => v.fixed).filter((x): x is string => !!x && laterThan(x, vs[0].version)).sort((a, b) => (laterThan(a, b) ? 1 : -1)).at(-1);
    return { risk, title: `Vulnerable dependency: ${k}`, where: [vs[0].file],
      description: `Part of what runs for visitors${inner ? " (pulled in by another package)" : ""}. ${vs.length} known vulnerabilit${vs.length === 1 ? "y" : "ies"} (OSV): ${vs.slice(0, 4).map((v) => `${v.id} ${v.summary}`).join("; ")}. Whether the site uses the affected function was not checked.`,
      solution: fixed ? `Upgrade ${vs[0].pkg} to ${fixed} or later (the first version with the fix), then update the lockfile.` : `No fixed version is published yet: see ${vs.map((v) => `https://osv.dev/vulnerability/${v.id}`).slice(0, 2).join(", ")} for workarounds.`,
      source: "Dependency check (OSV)", cwe: "1395" };
  });
  // Build tools, tests and example projects: one note, never a defect of the site.
  const dev = [...new Set(all.filter((x) => x.dev).map((v) => `${v.pkg}@${v.version}`))];
  if (dev.length) deps.push({ risk: "Info", title: "Development packages with known vulnerabilities", where: [...new Set(all.filter((x) => x.dev).map((v) => v.file))].slice(0, 6),
    description: `${dev.length} package(s) used only by developers, tests or example projects: ${dev.slice(0, 15).join(", ")}${dev.length > 15 ? ", …" : ""}. They are not part of what visitors get.`,
    solution: "Update them with the next maintenance round (npm audit fix); nothing on the site is at risk.", source: "Dependency check (OSV)", cwe: "1395" });
  const secrets = (r.secrets ?? []).map((s) => ({ risk: "High" as const, title: `Secret in the code: ${s.kind}`, where: [`${s.file}:${s.line}`],
    description: `A value in the format of a ${s.kind} (${s.masked}) is committed to the repository; anyone who can read the code can use it.`,
    solution: "Revoke and rotate the key now (it is already exposed), remove it from the code and its history, and load it from a secret store or environment variable.", source: "Secret scan", cwe: "798" }));
  return [...deps, ...secrets];
}

import { createHash } from "node:crypto";
import type { APIRequestContext } from "playwright";
import { PRIVATE_PATH, SEO_RULES } from "@qa/core/seo-rules.ts";
import type { Severity } from "@qa/core/triage.ts";

/**
 * SEO & quality checks (the rules and their severity: packages/core/src/seo-rules.ts). Deterministic: every check is a
 * fact about robots.txt, the sitemap, a response header or the page's HTML. The server HTML is read first (what every
 * crawler receives); when a render function is given, a page whose title, description, canonical or viewport is missing
 * there is rendered once in a browser (as Google does), and only what is still missing after rendering is a defect.
 */
export interface SeoPage {
  path: string; status: number; title?: string; description?: string; canonical?: string[]; viewport: boolean; noindex: boolean; noindexHeader: boolean;
  h1: number; hreflang: { lang: string; href: string }[]; jsonLd: { ok: boolean; error?: string }[]; badLinks: string[]; clientRendered: boolean;
  /** What only the rendered page had (the server HTML did not). */
  renderedOnly?: ("title" | "description" | "canonical" | "viewport")[];
  blockedBy?: string; error?: string;
  /** Open Graph title and image; a hash of the page's visible text (for duplicate content); the redirect hops to reach it. */
  ogTitle?: boolean; ogImage?: boolean; contentHash?: string; redirects?: string[]; redirectLoop?: boolean;
}
export interface RobotsRules { groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[]; sitemaps: string[]; invalid: string[] }
export interface SeoResult {
  /** Addresses that gave no answer: not judged. */ unanswered?: string[];
  origin: string; robots: { status: number; disallowAll: boolean; sitemaps: string[]; invalid: string[] };
  sitemap: { url: string; status: number; urls: number; valid: boolean; broken: { url: string; status: number }[]; checked: number };
  pages: SeoPage[]; checks: string[]; rendered: number; ms: number;
}
export interface SeoFinding { check: string; label: string; severity: Severity; path: string; detail: string }

// ---------------- HTML ----------------
const attr = (tag: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)?.slice(2).find((x) => x !== undefined);
const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const strip = (html: string) => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, (m) => (/^<script[^>]*application\/ld\+json/i.test(m) ? m : ""));
// BCP 47 (language[-script][-region]) or x-default, as Lighthouse's hreflang audit accepts.
const HREFLANG = /^(x-default|[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?)$/i;

export function parseHead(html: string): Omit<SeoPage, "path" | "status" | "noindexHeader"> {
  const clean = strip(html);
  const head = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(clean)?.[1] ?? clean;
  const metas = head.match(/<meta\b[^>]*>/gi) ?? [], links = head.match(/<link\b[^>]*>/gi) ?? [];
  const named = (n: string) => metas.filter((m) => (attr(m, "name") ?? "").toLowerCase() === n);
  const robots = [...named("robots"), ...named("googlebot")].map((m) => attr(m, "content") ?? "").join(",");
  const rel = (l: string) => (attr(l, "rel") ?? "").toLowerCase().split(/\s+/);
  const body = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(clean)?.[1] ?? "";
  const text = body.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1];
  const desc = named("description")[0];
  const anchors = clean.match(/<a\b[^>]*>/gi) ?? [];
  return {
    title: title !== undefined && decode(title) ? decode(title) : undefined,
    description: desc ? decode(attr(desc, "content") ?? "") || undefined : undefined,
    canonical: links.filter((l) => rel(l).includes("canonical")).map((l) => attr(l, "href") ?? ""),
    viewport: named("viewport").some((m) => /width\s*=/.test(attr(m, "content") ?? "")),
    noindex: /\b(noindex|none)\b/i.test(robots),
    h1: (body.match(/<h1\b/gi) ?? []).length,
    hreflang: links.filter((l) => rel(l).includes("alternate") && attr(l, "hreflang") !== undefined).map((l) => ({ lang: attr(l, "hreflang") ?? "", href: attr(l, "href") ?? "" })),
    jsonLd: (clean.match(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi) ?? []).map((s) => { try { JSON.parse(s.replace(/^<script[^>]*>|<\/script>$/gi, "")); return { ok: true }; } catch (e) { return { ok: false, error: (e as Error).message.slice(0, 120) }; } }),
    // Lighthouse crawlable-anchors: an anchor with a javascript: URL, or without an href but with a click handler.
    badLinks: anchors.filter((a) => { const h = attr(a, "href"); return h === undefined ? /\sonclick\s*=/i.test(a) && !/\s(name|id)\s*=/i.test(a) : /^\s*javascript:(?!\s*void\(0\)\s*;?\s*$)/i.test(h); }).map((a) => a.slice(0, 120)),
    // Little text in the server HTML and scripts present: the page is built by JavaScript.
    clientRendered: text.length < 200 && /<script\b/i.test(body),
    ogTitle: metas.some((m) => /^og:title$/i.test(attr(m, "property") ?? "")), ogImage: metas.some((m) => /^og:image$/i.test(attr(m, "property") ?? "")),
    // Only pages with real text are compared (a near-empty shell is not "duplicate content").
    contentHash: text.length >= 200 ? createHash("sha1").update(text.toLowerCase()).digest("hex").slice(0, 16) : undefined,
  };
}

// ---------------- robots.txt (RFC 9309) ----------------
const KNOWN = /^(user-agent|allow|disallow|sitemap|crawl-delay|host|clean-param|request-rate|visit-time|noindex)$/i;
export function parseRobots(text: string): RobotsRules {
  const r: RobotsRules = { groups: [], sitemaps: [], invalid: [] };
  let cur: RobotsRules["groups"][number] | undefined, lastWasAgent = false;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*/, "").trim(); if (!line) return;
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m || !KNOWN.test(m[1])) { r.invalid.push(`line ${i + 1}: "${raw.trim().slice(0, 60)}"${m ? " (unknown directive)" : " (not a directive)"}`); return; }
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === "sitemap") { if (!/^https?:\/\//i.test(val)) r.invalid.push(`line ${i + 1}: Sitemap must be an absolute URL ("${val.slice(0, 60)}")`); r.sitemaps.push(val); lastWasAgent = false; return; }
    if (key === "user-agent") { if (!lastWasAgent || !cur) { cur = { agents: [], rules: [] }; r.groups.push(cur); } cur.agents.push(val.toLowerCase()); lastWasAgent = true; return; }
    lastWasAgent = false;
    if (key === "allow" || key === "disallow") {
      if (!cur) { r.invalid.push(`line ${i + 1}: ${m[1]} before any User-agent`); return; }
      if (val && !val.startsWith("/") && !val.startsWith("*")) r.invalid.push(`line ${i + 1}: path must start with "/" ("${val.slice(0, 60)}")`);
      if (val || key === "allow") cur.rules.push({ allow: key === "allow", path: val }); // an empty Disallow allows everything
    }
  });
  return r;
}
/** The rules for Googlebot (its own group, else *), RFC 9309 matching: the longest match wins, Allow wins a tie. */
export function robotsAllows(rules: RobotsRules, path: string, agent = "googlebot"): { allowed: boolean; rule?: string } {
  const g = rules.groups.filter((x) => x.agents.includes(agent)), group = g.length ? g : rules.groups.filter((x) => x.agents.includes("*"));
  let best: { allow: boolean; path: string } | undefined;
  for (const r of group.flatMap((x) => x.rules)) {
    // "*" matches any characters; a "$" at the end anchors the end of the path (anywhere else it is a literal "$").
    const end = r.path.endsWith("$"), body = end ? r.path.slice(0, -1) : r.path;
    const re = new RegExp(`^${body.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}${end ? "$" : ""}`);
    if (!re.test(path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow && !best.allow)) best = r;
  }
  return best && !best.allow ? { allowed: false, rule: `Disallow: ${best.path}` } : { allowed: true };
}

// ---------------- the audit ----------------
export async function seoAudit(req: APIRequestContext, origin: string, paths: string[], o: { max?: number; deadline?: number; render?: (url: string) => Promise<string | undefined>; sitemapSample?: number; pauseMs?: number } = {}): Promise<SeoResult> {
  const t0 = Date.now(), base = new URL(origin).origin, deadline = o.deadline ?? Date.now() + 120_000;
  const unanswered: string[] = [];
  /** No answer is asked again (twice, with a pause), and never judged. */
  const get = async (u: string) => {
    let r = await ask(u);
    for (let i = 1; i <= 2 && !r.status && Date.now() < deadline; i++) { await new Promise((x) => setTimeout(x, (o.pauseMs ?? 2000) * i)); r = await ask(u); }
    if (!r.status) unanswered.push(new URL(u).pathname);
    return r;
  };
  const ask = async (u: string): Promise<{ status: number; headers: Record<string, string>; text: string; error?: string }> => {
    try { const r = await req.get(u, { timeout: 15_000, maxRedirects: 5, failOnStatusCode: false }); const h = r.headers(); return { status: r.status(), headers: h, text: /text|xml|html|json/.test(h["content-type"] ?? "") ? await r.text() : "" }; }
    catch (e) { return { status: 0, headers: {} as Record<string, string>, text: "", error: (e as Error).message.split("\n")[0] }; }
  };
  const rb = await get(`${base}/robots.txt`);
  const robotsUsable = rb.status >= 200 && rb.status < 300 && !/^\s*<(!doctype|html)/i.test(rb.text);
  const rules = robotsUsable ? parseRobots(rb.text) : { groups: [], sitemaps: [], invalid: [] };
  const disallowAll = robotsUsable && !robotsAllows(rules, "/").allowed && !robotsAllows(rules, "/", "*").allowed;

  // The sitemap: the one robots.txt names, else /sitemap.xml; a sitemap index is followed to its first sitemap.
  let smUrl = (() => { try { return new URL(rules.sitemaps.find((s) => /^https?:/i.test(s)) ?? rules.sitemaps[0] ?? "/sitemap.xml", base).toString(); } catch { return `${base}/sitemap.xml`; } })();
  let sm = await get(smUrl);
  if (/<sitemapindex\b/i.test(sm.text)) { const first = /<loc>\s*([^<\s]+)\s*<\/loc>/i.exec(sm.text)?.[1]; if (first) { const child = await get(first); if (/<urlset\b/i.test(child.text)) { smUrl = first; sm = child; } } }
  const smValid = sm.status >= 200 && sm.status < 300 && /<urlset\b/i.test(sm.text);
  const locs = smValid ? [...sm.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decode(m[1])) : [];
  // A fixed sample (the first N listed, on this site): the same sitemap gives the same result.
  const sample = locs.filter((u) => { try { return new URL(u).origin === base; } catch { return false; } }).slice(0, o.sitemapSample ?? 15);
  const broken: { url: string; status: number }[] = []; let sampled = 0;
  const readSample = async () => { for (const u of sample) { if (Date.now() > deadline) break; const r = await get(u); if (!r.status) continue; sampled++; if (r.status >= 400) broken.push({ url: new URL(u).pathname, status: r.status }); } };

  const pages: SeoPage[] = []; let rendered = 0;
  for (const p of [...new Set(paths)].slice(0, o.max ?? 40)) {
    if (Date.now() > deadline) break;
    const url = new URL(p, base).toString();
    // The redirect hops to reach the page (followed by hand, at most 10, as Google does).
    const redirects: string[] = []; let redirectLoop = false;
    { let at = url; const seen = new Set([url]);
      for (let i = 0; i < 10; i++) {
        const h = await req.fetch(at, { method: "GET", maxRedirects: 0, timeout: 15_000, failOnStatusCode: false }).catch(() => undefined);
        const loc = h && h.status() >= 300 && h.status() < 400 ? h.headers()["location"] : undefined;
        await h?.dispose().catch(() => {});
        if (!loc) break;
        at = new URL(loc, at).toString(); redirects.push(new URL(at).pathname + new URL(at).search);
        if (seen.has(at)) { redirectLoop = true; break; } seen.add(at);
      } }
    const r = await get(url);
    if (!r.status || r.status >= 400 || !/<html|<head|<title/i.test(r.text)) { pages.push({ path: p, status: r.status, viewport: false, noindex: false, noindexHeader: false, h1: 0, hreflang: [], jsonLd: [], badLinks: [], clientRendered: false, canonical: [], error: r.status ? `HTTP ${r.status}` : (r as { error?: string }).error ?? "no answer" }); continue; }
    const page: SeoPage = { path: p, status: r.status, noindexHeader: /\b(noindex|none)\b/i.test(r.headers["x-robots-tag"] ?? ""), ...parseHead(r.text), ...(redirects.length ? { redirects } : {}), ...(redirectLoop ? { redirectLoop } : {}) };
    const missing = (x: SeoPage) => [!x.title && "title", !x.description && "description", !x.canonical?.length && "canonical", !x.viewport && "viewport"].filter(Boolean) as NonNullable<SeoPage["renderedOnly"]>;
    // Google renders JavaScript: what the server HTML lacks is looked for again in the rendered page.
    if (o.render && missing(page).length && Date.now() < deadline) {
      const html = await o.render(url).catch(() => undefined);
      if (html) {
        rendered++;
        const after = parseHead(html), fixed = missing(page).filter((k) => !missing({ ...page, ...after, noindexHeader: page.noindexHeader }).includes(k));
        if (fixed.length) { page.renderedOnly = fixed; for (const k of fixed) (page as unknown as Record<string, unknown>)[k] = (after as unknown as Record<string, unknown>)[k]; }
        page.noindex ||= after.noindex; page.h1 = Math.max(page.h1, after.h1); page.badLinks = [...new Set([...page.badLinks, ...after.badLinks])];
      }
    }
    const blocked = robotsUsable ? robotsAllows(rules, new URL(url).pathname + new URL(url).search) : { allowed: true };
    if (!blocked.allowed) page.blockedBy = blocked.rule;
    pages.push(page);
  }
  await readSample(); // after the pages: they matter more when time is short
  return { origin: base, robots: { status: rb.status, disallowAll, sitemaps: rules.sitemaps, invalid: rules.invalid },
    sitemap: { url: smUrl, status: sm.status, urls: locs.length, valid: smValid, broken, checked: sampled }, pages, unanswered: [...new Set(unanswered)],
    checks: Object.keys(SEO_RULES).filter((k) => !(/^robots_/.test(k) && !rb.status) && !(/^sitemap_(missing|invalid)$/.test(k) && !sm.status) && !(k === "sitemap_broken" && sampled < sample.length)), rendered, ms: Date.now() - t0 };
}

/** One finding per check and page (the registry joins a check's pages into one defect). Pages that did not load are skipped. */
export function seoFindings(r: SeoResult): SeoFinding[] {
  const out: SeoFinding[] = [], f = (check: keyof typeof SEO_RULES & string, path: string, detail: string) => out.push({ check, label: SEO_RULES[check].label, severity: SEO_RULES[check].severity, path, detail });
  if (r.robots.status >= 500) f("robots_5xx", "/robots.txt", `GET /robots.txt answered ${r.robots.status}`);
  if (r.robots.disallowAll) f("robots_disallow_all", "/robots.txt", "robots.txt disallows / for Googlebot and for every crawler (User-agent: *)");
  if (r.robots.invalid.length) f("robots_invalid", "/robots.txt", r.robots.invalid.slice(0, 5).join("; ") + (r.robots.invalid.length > 5 ? `; and ${r.robots.invalid.length - 5} more` : ""));
  const smPath = (() => { try { return new URL(r.sitemap.url).pathname; } catch { return "/sitemap.xml"; } })();
  if (!r.sitemap.valid && (r.sitemap.status === 404 || r.sitemap.status === 410)) f("sitemap_missing", smPath, `GET ${smPath} answered ${r.sitemap.status || "nothing"}`);
  else if (!r.sitemap.valid && r.sitemap.status) f("sitemap_invalid", smPath, `GET ${smPath} answered ${r.sitemap.status}${r.sitemap.status < 400 ? " without <urlset> or <sitemapindex>" : ""}`);
  if (r.sitemap.broken.length) f("sitemap_broken", smPath, `${r.sitemap.broken.length} of the first ${r.sitemap.checked} listed page(s) do not load: ${r.sitemap.broken.slice(0, 6).map((b) => `${b.url} (${b.status || "no answer"})`).join(", ")}`);
  const ok = r.pages.filter((p) => !p.error);
  const byTitle = new Map<string, string[]>(), byDesc = new Map<string, string[]>();
  for (const p of ok) {
    const js = (k: string) => p.renderedOnly?.includes(k as never);
    if (p.blockedBy) f("page_blocked", p.path, `robots.txt ${p.blockedBy} matches ${p.path}`);
    if (p.noindex || p.noindexHeader) f(PRIVATE_PATH.test(p.path) ? "noindex_private" : "noindex", p.path, p.noindexHeader ? "the X-Robots-Tag response header contains noindex" : '<meta name="robots"> contains noindex');
    if (!p.title) f("title_missing", p.path, p.clientRendered ? "no <title>, not even after the page's JavaScript ran" : "no <title> in the page");
    else {
      byTitle.set(p.title, [...(byTitle.get(p.title) ?? []), p.path]);
      if (js("title")) f("title_js_only", p.path, `the server HTML has no <title>; JavaScript sets "${p.title.slice(0, 60)}"`);
      if (p.title.length < 10 || p.title.length > 70) f("title_length", p.path, `${p.title.length} characters: "${p.title.slice(0, 80)}"`);
    }
    if (!p.description) f("description_missing", p.path, 'no <meta name="description">');
    else { byDesc.set(p.description, [...(byDesc.get(p.description) ?? []), p.path]); if (js("description")) f("description_js_only", p.path, "the server HTML has no meta description; JavaScript adds it"); }
    const canon = (p.canonical ?? []).filter(Boolean);
    if (!canon.length) f("canonical_missing", p.path, 'no <link rel="canonical">');
    else {
      const why: string[] = [];
      if (new Set(canon).size > 1) why.push(`${new Set(canon).size} different canonical links`);
      for (const c of new Set(canon)) {
        let u: URL | undefined; try { u = new URL(c); } catch { why.push(`"${c.slice(0, 60)}" is not an absolute URL`); continue; }
        if (u.hostname.replace(/^www\./, "") !== new URL(r.origin).hostname.replace(/^www\./, "")) why.push(`points to another site (${u.hostname})`);
        else if (u.pathname === "/" && p.path !== "/" && !u.search) why.push("points to the home page from another page");
      }
      if (why.length) f("canonical_invalid", p.path, why.join("; "));
    }
    if (!p.viewport) f("viewport_missing", p.path, 'no <meta name="viewport" content="width=…">');
    const badLang = p.hreflang.filter((h) => !HREFLANG.test(h.lang) || !/^https?:\/\//i.test(h.href));
    if (badLang.length) f("hreflang_invalid", p.path, badLang.slice(0, 4).map((h) => `hreflang="${h.lang}" href="${h.href.slice(0, 50)}"`).join("; "));
    const badLd = p.jsonLd.filter((j) => !j.ok);
    if (badLd.length) f("structured_data_invalid", p.path, `${badLd.length} JSON-LD block(s) do not parse: ${badLd[0].error}`);
    if (p.badLinks.length) f("links_not_crawlable", p.path, `${p.badLinks.length} anchor(s), e.g. ${p.badLinks[0]}`);
    if (!p.h1) f("h1_missing", p.path, "no <h1>");
    if (!p.ogTitle || !p.ogImage) f("og_missing", p.path, `no ${[!p.ogTitle && "og:title", !p.ogImage && "og:image"].filter(Boolean).join(" or ")}`);
    if (p.redirectLoop) f("redirect_loop", p.path, `${p.path} → ${(p.redirects ?? []).join(" → ")} (back to an address already visited)`);
    else if ((p.redirects?.length ?? 0) > 1) f("redirect_chain", p.path, `${p.redirects!.length} hops: ${p.path} → ${p.redirects!.join(" → ")}`);
  }
  for (const [t, ps] of byTitle) if (ps.length > 1) for (const p of ps) f("title_duplicate", p, `"${t.slice(0, 80)}" is the title of ${ps.length} pages: ${ps.slice(0, 6).join(", ")}${ps.length > 6 ? ", …" : ""}`);
  const byText = new Map<string, string[]>();
  for (const p of ok) if (p.contentHash) byText.set(p.contentHash, [...(byText.get(p.contentHash) ?? []), p.path]);
  for (const ps of byText.values()) if (ps.length > 1) for (const p of ps) f("duplicate_content", p, `the same text as ${ps.filter((x) => x !== p).slice(0, 5).join(", ")}`);
  for (const [t, ps] of byDesc) if (ps.length > 1) for (const p of ps) f("description_duplicate", p, `"${t.slice(0, 80)}" is the description of ${ps.length} pages: ${ps.slice(0, 6).join(", ")}${ps.length > 6 ? ", …" : ""}`);
  return out;
}

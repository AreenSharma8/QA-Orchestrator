import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { isPrivateHost } from "@qa/core/scope.ts";

/**
 * Off-site links: the explorer never follows a link to another site (a guardrail), so without this check those links
 * are neither tested nor reported. Each unique off-site URL found on the site's pages (the walk-through's site map, and
 * the explorer's graph for links inside menus) is requested once: HEAD, then GET when HEAD is refused, following
 * redirects by hand. No clicking, no cookies, no body read. Links that lead to a private or internal address (the
 * page's content is untrusted) are never requested.
 *
 * Results: ok (2xx/3xx), restricted (401/403: a sign-in wall or bot protection; reachable, not a defect), broken
 * (404/410, or the host does not exist; re-checked once, then a confirmed defect), inconclusive (5xx, timeout, 429:
 * re-checked once, listed, not a defect), app (vscode://, cursor://: opens a desktop app, format checked only), and
 * refused (a private address, or a scheme that is not checked).
 */
export interface OffsiteLink { url: string; text: string; pages: string[] }
export type LinkResult = "ok" | "restricted" | "broken" | "inconclusive" | "app" | "refused";
export interface LinkCheck extends OffsiteLink { result: LinkResult; status?: number; finalUrl?: string; ms?: number; note: string }
export interface LinkReport { ran: boolean; checked: number; found: number; limit: number; results: LinkCheck[]; note: string }

const APP_SCHEMES = /^(vscode|vscode-insiders|cursor|windsurf|zed|jetbrains|idea|slack|zoommtg|msteams|spotify|figma|notion|obsidian):/i;
/** Links that carry a prompt for an AI chat: reachability is checked; whether the prompt is filled in is not measurable. */
const PROMPT_LINK = /^(https:\/\/(chatgpt\.com|chat\.openai\.com|claude\.ai|cursor\.com|scira\.ai|perplexity\.ai|t3\.chat|gemini\.google\.com)\/)/i;
const readJson = <T>(f: string, d: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const bare = (h: string) => h.toLowerCase().replace(/^www\./, "");

/** The off-site links of a run, from its site map and its explorer graph, one entry per URL with the pages it is on. */
export function collectOffsite(outDir: string, host: string): OffsiteLink[] {
  const own = bare(host), by = new Map<string, OffsiteLink>();
  const add = (href: unknown, text: unknown, page: string) => {
    if (typeof href !== "string" || !href) return;
    let u: URL; try { u = new URL(href); } catch { return; }
    if (/^(mailto|tel|sms|javascript|data|blob|about):/i.test(u.protocol)) return; // contact links have their own check
    if (/^https?:$/.test(u.protocol) && (bare(u.hostname) === own || bare(u.hostname).endsWith(`.${own}`))) return;
    u.hash = "";
    const key = u.toString(), cur = by.get(key) ?? { url: key, text: String(text ?? "").trim().slice(0, 80), pages: [] };
    if (page && !cur.pages.includes(page)) cur.pages.push(page);
    if (!cur.text && text) cur.text = String(text).trim().slice(0, 80);
    by.set(key, cur);
  };
  const map = readJson<{ pages?: { path?: string; url?: string; links?: { href?: string; text?: string }[] }[] } | null>(path.join(outDir, "explore", "site-map.json"), null);
  for (const p of map?.pages ?? []) for (const l of p.links ?? []) add(l.href, l.text, p.path ?? p.url ?? "");
  // The explorer's graph: links found inside menus and panels (an "Open in ChatGPT" item of a dropdown).
  const graph = readJson<unknown>(path.join(outDir, "explore", "graph.json"), null);
  const walk = (o: unknown, page: string) => {
    if (Array.isArray(o)) { for (const x of o) walk(x, page); return; }
    if (!o || typeof o !== "object") return;
    const r = o as Record<string, unknown>, here = typeof r.url === "string" && /^https?:/.test(r.url) && r.elements ? new URL(r.url).pathname : page;
    if (typeof r.href === "string" && (r.kind === "external_link" || r.role === "link" || r.name)) add(r.href, r.name ?? r.label, here);
    for (const v of Object.values(r)) if (v && typeof v === "object") walk(v, here);
  };
  walk(graph, "");
  return [...by.values()];
}

/** True when the host is, or resolves to, a private, loopback or link-local address. */
async function isPrivate(hostname: string): Promise<boolean> {
  const h = hostname.replace(/^\[|\]$/g, "");
  if (isPrivateHost(h)) return true;
  const priv6 = (a: string) => /^(::1|::|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|::ffff:(10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\.)/i.test(a);
  if (net.isIP(h)) return net.isIPv6(h) ? priv6(h) : false;
  const addrs = await dns.lookup(h, { all: true }).catch(() => undefined);
  if (!addrs) return false; // does not resolve: the request reports it
  return addrs.some((a) => (a.family === 6 ? priv6(a.address) : isPrivateHost(a.address)));
}

export interface CheckOptions { timeoutMs?: number; concurrency?: number; limit?: number; fetchImpl?: typeof fetch; resolvePrivate?: (host: string) => Promise<boolean>; retryDelayMs?: number }
const UA = "Mozilla/5.0 (compatible; QA-Orchestrator link check)";

/** One request with redirects followed by hand (every hop is checked against private addresses). */
async function probe(url: string, o: Required<Pick<CheckOptions, "timeoutMs" | "fetchImpl" | "resolvePrivate">>): Promise<{ status?: number; finalUrl: string; ms: number; error?: string; refused?: string }> {
  const t0 = Date.now();
  let cur = url;
  for (let hop = 0; hop <= 5; hop++) {
    const u = new URL(cur);
    if (!/^https?:$/.test(u.protocol)) return { finalUrl: cur, ms: Date.now() - t0, refused: `redirects to ${u.protocol} (not checked)` };
    if (await o.resolvePrivate(u.hostname)) return { finalUrl: cur, ms: Date.now() - t0, refused: "leads to a private or internal address (never requested)" };
    let res: Response | undefined, err = "";
    for (const method of ["HEAD", "GET"] as const) {
      const ac = new AbortController(), timer = setTimeout(() => ac.abort(), o.timeoutMs);
      try {
        res = await o.fetchImpl(cur, { method, redirect: "manual", signal: ac.signal, headers: { "user-agent": UA, accept: "text/html,*/*;q=0.8" } });
        await res.body?.cancel().catch(() => {});
      } catch (e) { err = (e as Error).name === "AbortError" ? "timed out" : ((e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message); res = undefined; }
      finally { clearTimeout(timer); }
      // Some servers refuse HEAD (405, 501, or 403/404 to HEAD only): ask again with GET.
      if (!res || ![403, 404, 405, 501].includes(res.status) || method === "GET") break;
    }
    if (!res) return { finalUrl: cur, ms: Date.now() - t0, error: err };
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) { cur = new URL(loc, cur).toString(); continue; }
    return { status: res.status, finalUrl: cur, ms: Date.now() - t0 };
  }
  return { finalUrl: cur, ms: Date.now() - t0, error: "more than 5 redirects" };
}

function judge(l: OffsiteLink, p: Awaited<ReturnType<typeof probe>>): LinkCheck {
  const base = { ...l, status: p.status, finalUrl: p.finalUrl !== l.url ? p.finalUrl : undefined, ms: p.ms };
  const prompt = PROMPT_LINK.test(l.url) ? " It carries a prompt for an AI chat: whether the prompt is filled in cannot be measured; check it by hand." : "";
  if (p.refused) return { ...base, result: "refused", note: p.refused };
  if (p.error) {
    const gone = /ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|ENODATA/.test(p.error);
    return { ...base, result: gone ? "broken" : "inconclusive", note: gone ? "the host does not exist (DNS lookup failed)" : `no answer: ${p.error}` };
  }
  const s = p.status!;
  if (s < 400) return { ...base, result: "ok", note: `HTTP ${s}${base.finalUrl ? ` after redirects to ${base.finalUrl}` : ""}.${prompt}`.trim() };
  if (s === 401 || s === 403) return { ...base, result: "restricted", note: `HTTP ${s}: the site asks to sign in or blocks automated requests; the link is reachable.${prompt}` };
  if (s === 404 || s === 410) return { ...base, result: "broken", note: `HTTP ${s}: the page does not exist` };
  return { ...base, result: "inconclusive", note: `HTTP ${s}${s === 429 ? ": rate limited" : s >= 500 ? ": the other site had a server error" : ""}; not counted as a defect` };
}

/** Checks the links (unique URLs, at most `limit`, a few at a time); broken and inconclusive ones are re-checked once. */
export async function checkLinks(links: OffsiteLink[], opts: CheckOptions = {}): Promise<LinkReport> {
  const o = { timeoutMs: opts.timeoutMs ?? 10_000, fetchImpl: opts.fetchImpl ?? fetch, resolvePrivate: opts.resolvePrivate ?? isPrivate };
  const limit = opts.limit ?? 300, conc = Math.max(1, opts.concurrency ?? 6);
  const todo = links.slice(0, limit), out: LinkCheck[] = new Array(todo.length);
  let next = 0;
  const one = async (l: OffsiteLink): Promise<LinkCheck> => {
    let u: URL; try { u = new URL(l.url); } catch { return { ...l, result: "refused", note: "not a valid URL" }; }
    if (APP_SCHEMES.test(l.url)) return { ...l, result: "app", note: `opens a desktop app (${u.protocol.replace(":", "")}); the link is well formed, but a browser test cannot open the app` };
    if (!/^https?:$/.test(u.protocol)) return { ...l, result: "refused", note: `${u.protocol} links are not checked` };
    let r = judge(l, await probe(l.url, o));
    if (r.result === "broken" || r.result === "inconclusive") {
      await new Promise((res) => setTimeout(res, opts.retryDelayMs ?? 1500));
      const again = judge(l, await probe(l.url, o));
      // Broken twice: confirmed. Broken once then fine (or the reverse): inconclusive, never a defect.
      r = again.result === r.result ? { ...again, note: `${again.note} (same result when re-checked)` } : again.result === "ok" || again.result === "restricted" ? again : { ...again, result: "inconclusive", note: `${again.note} (first check: ${r.note})` };
    }
    return r;
  };
  await Promise.all(Array.from({ length: Math.min(conc, todo.length) }, async () => { while (next < todo.length) { const i = next++; out[i] = await one(todo[i]); } }));
  const broken = out.filter((r) => r.result === "broken").length;
  return { ran: true, checked: out.length, found: links.length, limit, results: out,
    note: `${out.length} off-site link(s) checked${links.length > limit ? ` (the first ${limit} of ${links.length})` : ""}: ${broken} broken, ${out.filter((r) => r.result === "ok" || r.result === "restricted").length} reachable, ${out.filter((r) => r.result === "inconclusive").length} inconclusive` };
}

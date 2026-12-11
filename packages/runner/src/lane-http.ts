import type { Page, Request } from "playwright";
import type { Defect } from "@qa/core/events.ts";

/**
 * The HTTP rule, shared by the main window and every walk-through tab: which answers become findings.
 * - 5xx on anything: the server failed.
 * - 4xx on a page (document) or a data call (fetch/XHR); not 401 on a data call (signed-out callers are expected to get
 *   it), not a 404 page the run guessed itself, and not 4xx on images, fonts or scripts (reported by the console and the
 *   page checks, not as server errors).
 * - No answer at all: a failed request, unless the browser or the page cancelled it (ERR_ABORTED: navigation away,
 *   BLOCKED_BY_CLIENT: the run's own scope), or it is a beacon or a media range that browsers drop routinely.
 * Third-party hosts are not filtered here: triage records them as informational, so the rule is the same everywhere.
 */
export interface HttpEvent { method: string; path: string; status: number; type: string; failure?: string; hasResponse: boolean; guessed404?: boolean }
const CANCELLED = /ERR_ABORTED|BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_CLIENT|NS_BINDING_ABORTED|cancelled/i;
const ROUTINE_DROP = new Set(["ping", "media", "websocket", "eventsource", "beacon", "prefetch"]);
export function httpFindingFor(e: HttpEvent): { kind: "http_5xx" | "http_4xx" | "request_failed"; title: string } | undefined {
  const where = `${e.method} ${e.path}`, api = e.type === "xhr" || e.type === "fetch";
  if (e.status >= 500) return { kind: "http_5xx", title: `HTTP ${e.status} from ${where}` };
  if (e.status >= 400) {
    if (e.type === "document" && !(e.guessed404 && e.status === 404)) return { kind: "http_4xx", title: `HTTP ${e.status} from ${where}` };
    if (api && e.status !== 401) return { kind: "http_4xx", title: `HTTP ${e.status} from ${where}` };
    return undefined;
  }
  if (!e.hasResponse && e.failure && !CANCELLED.test(e.failure) && !ROUTINE_DROP.has(e.type)) return { kind: "request_failed", title: `Request failed: ${where}` };
  return undefined;
}

/**
 * HTTP errors seen in a walk-through lane (a page in its own browser context, beside the main window):
 * 5xx and 4xx answers and dropped requests become findings with the same titles the main window uses, so the same
 * failure seen in both places is one finding. Successful API calls are kept too (light, no bodies): they are the
 * evidence that an endpoint was called again and answered fine, which the registry needs to resolve a defect.
 */
export interface LaneEntry {
  id: number; method: string; url: string; status: number; type: string; ms: number; startedAt: string; mime: string; failure?: string;
  requestHeaders?: Record<string, string>; requestBody?: string; responseHeaders?: Record<string, string>; responseBody?: string;
}
export interface LaneHttpOptions {
  nextId: () => number;
  onEntry: (e: LaneEntry) => void;
  onDefect: (d: Pick<Defect, "kind" | "title" | "detail" | "requestId" | "step"> & { url?: string }) => Promise<void> | void;
  onSite: (url: string) => boolean;
  scrub?: (s: string) => string;
  scrubHeaders?: (h: Record<string, string>) => Record<string, string>;
  bodyLimit?: number;
}

export function recordLaneHttp(page: Page, o: LaneHttpOptions): void {
  const started = new Map<Request, number>(), scrub = o.scrub ?? ((s: string) => s), sh = o.scrubHeaders ?? ((h: Record<string, string>) => h), limit = o.bodyLimit ?? 20_000;
  page.on("request", (r) => started.set(r, Date.now()));
  const rec = async (r: Request, failure?: string) => {
    const t0 = started.get(r) ?? Date.now(); started.delete(r);
    const resp = await r.response().catch(() => null);
    const type = r.resourceType(), status = resp?.status() ?? 0, api = type === "xhr" || type === "fetch";
    if (!resp && failure && CANCELLED.test(failure)) return; // cancelled by the page, or blocked by the run's own scope
    if (!(status >= 400 || (!resp && failure) || (api && status > 0))) return;
    let pathname = ""; try { pathname = new URL(r.url()).pathname; } catch { return; }
    const e: LaneEntry = { id: o.nextId(), method: r.method(), url: scrub(r.url()), status, type, ms: Date.now() - t0, startedAt: new Date(t0).toISOString(), mime: resp?.headers()["content-type"] ?? "" };
    if (failure) e.failure = failure;
    if (status >= 400) {
      e.requestHeaders = sh(await r.allHeaders().catch(() => r.headers()));
      const pd = r.postData(); if (pd) e.requestBody = scrub(pd.slice(0, limit));
      if (resp) { e.responseHeaders = sh(await resp.allHeaders().catch(() => resp.headers())); const t = await resp.text().catch(() => undefined); if (t !== undefined) e.responseBody = scrub(t.slice(0, limit)); }
    }
    o.onEntry(e);
    const found = httpFindingFor({ method: e.method, path: pathname, status, type, failure, hasResponse: !!resp });
    if (found) await o.onDefect({ ...found, detail: found.kind === "request_failed" ? failure ?? "" : (e.responseBody ?? "").slice(0, 500), requestId: e.id, url: page.isClosed() ? undefined : page.url(), step: "Walk-through" });
  };
  page.on("requestfinished", (r) => void rec(r).catch(() => {}));
  page.on("requestfailed", (r) => void rec(r, r.failure()?.errorText ?? "failed").catch(() => {}));
}

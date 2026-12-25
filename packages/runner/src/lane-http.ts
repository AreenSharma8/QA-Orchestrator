import type { Page, Request } from "playwright";
import type { Defect } from "@qa/core/events.ts";

export { httpFindingFor, type HttpEvent } from "@qa/core/http-rule.ts";
import { CANCELLED, httpFindingFor } from "@qa/core/http-rule.ts";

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

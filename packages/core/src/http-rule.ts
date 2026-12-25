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
export const CANCELLED = /ERR_ABORTED|BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_CLIENT|NS_BINDING_ABORTED|cancelled/i;
export const ROUTINE_DROP = new Set(["ping", "media", "websocket", "eventsource", "beacon", "prefetch"]);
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

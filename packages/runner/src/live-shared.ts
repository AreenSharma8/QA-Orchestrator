import type { Page, Request } from "playwright";

/** Small helpers and limits that several parts of the live run use (live-run.ts, live-explore.ts, live-ai.ts). */
/** At most this much of a request or answer body is kept. */
export const BODY_LIMIT = 64 * 1024;
export const TESTER_BUDGET_MS = Number(process.env.QA_TESTER_BUDGET_S ?? 300) * 1000; // each batch of tester instructions gets at least this much AI time
/** An "anything to check?" answer written as steps to carry out ("click…", "go to… then…", several lines) runs as a task, not a pass/fail check. */
export const looksLikeSteps = (t: string) => /\n\s*\S/.test(t.trim()) || /→|->|\bthen\b/i.test(t) || /^\s*[-*\d.)\s]*(click|go|open|select|choose|add|proceed|fill|enter|type|navigate|move|scroll|log ?in|sign ?(in|up)|search|check ?out|buy|pick)\b/i.test(t);

/**
 * Whether a request belongs to the given page's main frame. Request.frame() throws for a navigation issued before its
 * frame exists (a link opening a new window or tab): that request is not the main frame's, so the answer is false.
 */
export function isMainFrame(r: Request, p: Page | undefined): boolean {
  if (!p) return false;
  try { return r.frame() === p.mainFrame(); } catch { return false; }
}

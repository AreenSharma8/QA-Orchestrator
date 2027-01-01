/**
 * Run lifecycle. A run is one execution request for a test session; its state is stored in app_runs and every change is
 * written to app_run_events with a per-run sequence number.
 *
 *   queued ──► running ──► passed | failed | cancelled
 *     │          │  ▲
 *     │          ▼  │ (retryable error, attempts left: backoff, then running again)
 *     │        retrying
 *     └──────────┴──────► interrupted   (worker gone / stalled too often: ends here; "Retry" starts a new run)
 *
 * A queued run refused before it starts (its site was removed from the allowed list, it has no plan) goes straight to failed.
 *
 * passed means the run finished; whether it found defects is its outcome (completed | defect_detected).
 */
export type RunState = "queued" | "running" | "retrying" | "interrupted" | "passed" | "failed" | "cancelled";
export type RunOutcome = "completed" | "defect_detected" | "failed" | "cancelled";
export type RunKind = "interactive" | "pr" | "scheduled";
export type ErrorKind = "retryable" | "fatal" | "stalled" | "cancelled";

export const ACTIVE_STATES: readonly RunState[] = ["queued", "running", "retrying"];
export const TERMINAL_STATES: readonly RunState[] = ["passed", "failed", "cancelled", "interrupted"];
/** Runs that ended without a result: listed for retry (the dead-letter list). */
export const DEAD_STATES: readonly RunState[] = ["failed", "interrupted"];

const NEXT: Record<RunState, readonly RunState[]> = {
  queued: ["running", "cancelled", "interrupted", "failed"], // failed: refused before it started (site no longer allowed, no plan)
  running: ["running", "passed", "failed", "cancelled", "retrying", "interrupted"], // running → running: a stalled run picked up again
  retrying: ["running", "cancelled", "failed", "interrupted"],
  passed: [], failed: [], cancelled: [], interrupted: [],
};
export const isTerminal = (s: RunState) => TERMINAL_STATES.includes(s);
export const isActive = (s: RunState) => ACTIVE_STATES.includes(s);
export const canTransition = (from: RunState, to: RunState) => NEXT[from].includes(to);

export class InvalidTransition extends Error {
  constructor(public from: RunState, public to: RunState) { super(`run cannot go from ${from} to ${to}`); }
}

/** The test session's state shown in the app, from its latest run. Cancelled and interrupted runs show as failed. */
export function sessionStateFor(state: RunState, outcome?: RunOutcome | null): "queued" | "running" | "completed" | "defect_detected" | "failed" {
  switch (state) {
    case "queued": case "retrying": return "queued";
    case "running": return "running";
    case "passed": return outcome === "defect_detected" ? "defect_detected" : "completed";
    default: return "failed";
  }
}

/** Queue priority: lower runs first. A tester waiting at the screen beats a pull-request check, which beats a scheduled one. */
export const PRIORITY: Record<RunKind, number> = { interactive: 1, pr: 5, scheduled: 10 };

/** Delay before retry n (1-based): 5 s, 10 s, 20 s ... capped at 2 minutes. */
export const backoffMs = (attempt: number, base = 5000) => Math.min(base * 2 ** Math.max(0, attempt - 1), 120_000);

/**
 * Whether an error is worth retrying: the infrastructure failed (browser did not start or crashed, network to a service
 * dropped, Docker/Redis/Postgres briefly unreachable). Anything else (a bug, a bad plan, a refused action) fails at once.
 */
export function isRetryable(e: unknown): boolean {
  const err = e as { code?: string; message?: string; name?: string } | undefined;
  const code = err?.code ?? "", msg = `${err?.name ?? ""} ${err?.message ?? String(e ?? "")}`;
  if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "57P01", "57P03", "53300"].includes(code)) return true;
  return /browserType\.launch|Failed to launch|Target (page, context or browser )?(has been )?closed|Browser has been closed|(Page|Target|Browser) crashed|browser has disconnected|Navigation failed because browser has disconnected|spawn .* (EAGAIN|ENOMEM)|out of memory|ENOMEM|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|Connection terminated unexpectedly|the database system is (starting up|shutting down)|sandbox could not start|Docker daemon|Cannot connect to the Docker|TimeoutError: browser/i.test(msg);
}

/**
 * The error to run again for, when a run that ended by itself failed because its browser died: the live run catches the
 * crash and returns a failed summary, so nothing is thrown. Undefined when it did not fail that way or no attempt is left.
 */
export function crashToRetry(s: { outcome: string; error?: string }, run: { attempt: number; max_attempts: number }): Error | undefined {
  if (s.outcome !== "failed" || !s.error || run.attempt >= run.max_attempts) return undefined;
  const e = new Error(s.error);
  return isRetryable(e) ? e : undefined;
}

/** The host a run is counted against for per-project concurrency (and, in Phase 2c, the scope allowlist). */
export function projectOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return url.toLowerCase(); }
}

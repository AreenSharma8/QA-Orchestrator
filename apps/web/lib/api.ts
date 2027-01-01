export class ApiError extends Error { constructor(public status: number, message: string, public code?: string) { super(message); } }

/** Requests the server does once per Idempotency-Key: safe to send again when the answer got lost. */
const ONCE = /^\/(sessions|sessions\/[^/]+\/start|runs\/[^/]+\/retry|drafts\/[^/]+\/push)$/;
/** Requests that wait for a model, Jira or a tested site. */
const LONG = /\/(ai|push|test|check)$|\/messages$/;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Same-origin fetch to the orchestrator (proxied). Unsafe methods carry the CSRF header the server requires. Every
 * request has a time limit. Starting or retrying a run, creating a session and pushing to Jira carry an
 * Idempotency-Key, and are sent again when the connection was lost: the server still does them only once.
 */
export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const once = method === "POST" && ONCE.test(path), key = once ? newKey() : undefined;
  for (let left = once ? 3 : 0; ; left--) {
    try { return await send<T>(path, method, init.body, key); }
    catch (e) {
      const again = e instanceof ApiError && (e.code === "unreachable" || e.code === "in_progress");
      if (!again || left <= 0) throw e;
      await pause(e.code === "in_progress" ? 3000 : 1000);
    }
  }
}
/** crypto.randomUUID needs https or localhost; getRandomValues works everywhere. */
const newKey = () => [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
async function send<T>(path: string, method: string, body: unknown, key?: string): Promise<T> {
  let res: Response, data: unknown;
  try {
    res = await fetch(`/api${path}`, {
      method, credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(LONG.test(path) ? 300_000 : method === "GET" ? 30_000 : 90_000),
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(method !== "GET" ? { "x-qa-csrf": "1" } : {}), ...(key ? { "idempotency-key": key } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    data = await res.json().catch((e: Error) => { if (e.name === "TimeoutError") throw e; return undefined; });
  } catch (e) {
    if ((e as Error).name === "TimeoutError") throw new ApiError(504, "the server took too long to answer; try again", "timeout");
    throw new ApiError(0, "the orchestrator API could not be reached", "unreachable");
  }
  if (!res.ok) {
    // No JSON error from the orchestrator: the proxy could not reach it (it answers 5xx with a page). Status 0 = unreachable.
    if (!data || typeof (data as { error?: unknown }).error !== "string") throw new ApiError(0, "the orchestrator API could not be reached", "unreachable");
    throw new ApiError(res.status, (data as { error: string }).error, (data as { code?: string }).code);
  }
  return (data ?? {}) as T;
}
/** One page of a long list; `next` is the cursor of the following page (null: that was all). */
export interface Page<T> { items: T[]; next: string | null }

export type Role = "owner" | "admin" | "member";
export interface Me { user: { id: string; email: string; name: string; role: Role; mustChangePassword: boolean; sso: boolean }; workspaceId: string; workspaces: { id: string; name: string; role: Role }[] }
export interface ModuleReadiness { runs: "yes" | "limited" | "no"; reason?: string; fix?: { profile?: string; settings?: string } }
export interface Option { value: string; label: string; /** Second line (what it covers). */ hint?: string; /** Support badge: available, partial, not_available, requires_access. */ badge?: string; /** What this version runs, or what it needs. */ note?: string; /** Testing modules: whether it will run, per scan profile. */ readiness?: Record<string, ModuleReadiness> }
export type Question =
  | { id: string; kind: "confirm"; prompt: string; required: true }
  | { id: string; kind: "choice"; prompt: string; options: Option[]; required: boolean; default?: string }
  | { id: string; kind: "multi"; prompt: string; options: Option[]; required: boolean; default?: string[] }
  | { id: string; kind: "text"; prompt: string; required: false; placeholder?: string }
  | { id: string; kind: "credential"; prompt: string; required: true };
export interface Probe { url: string; finalUrl: string; status: number; ms: number; title: string; spa: boolean; hasLogin: boolean; hasSignup: boolean; hasCart: boolean; hasCheckout: boolean; payments: string[]; error?: string }
export interface Plan { flows: string[]; credentials?: { label: string }; expected?: string; allowPlaceOrder: boolean; host: string }
export type SessionState = "idle" | "clarifying" | "ready" | "queued" | "running" | "defect_detected" | "completed" | "failed";
export interface InputField { key: string; label: string; type: string; required: boolean; options?: string[] }
export interface Attachment { id: string; type: string; size: number; name?: string }
export interface ReplyTiming { receivedAt: string; ackMs: number; firstWordsMs?: number; totalMs?: number; stages: { name: string; ms: number }[]; images: number }
export interface Message { id: number; role: "ai" | "user" | "system"; body: { text: string; questions?: string[]; ready?: boolean; hint?: boolean; help?: boolean; attachments?: Attachment[];
  ai?: boolean; pending?: boolean; status?: string; timing?: ReplyTiming; model?: string; cancelled?: boolean; superseded?: boolean; error?: string;
  inputRequest?: { id: string; fields: InputField[] }; answered?: boolean; inputAnswer?: boolean; newSession?: string }; created_at: string }
export interface RunTiming { queuedMs?: number; warmUpMs?: number; stages: { name: string; startedAt: string; ms: number; parallel?: boolean }[];
  ai: { calls: number; totalMs: number; avgMs: number; withImage: number; textOnly: number; interrupted: number; slowest?: { kind: string; ms: number } } }
export interface PerfRun { id: string; target_url: string; state: SessionState; verdict?: ReleaseVerdict | null; created_at: string; outcome: string | null; duration_ms: number | null; timing: RunTiming | null; ai_calls: number | null }
export interface PerfReply { id: number; session_id: string; target_url: string; created_at: string; timing: ReplyTiming; model: string | null; cancelled: boolean | null; error: string | null }

/** Uploads one image for a chat message (raw body; the server checks the file's content). */
export async function uploadImage(sid: string, file: Blob, name: string): Promise<Attachment> {
  const res = await fetch(`/api/sessions/${sid}/uploads`, { method: "POST", credentials: "same-origin", headers: { "content-type": file.type || "application/octet-stream", "x-qa-csrf": "1", "x-file-name": encodeURIComponent(name.slice(0, 80)) }, body: file });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? `upload failed (HTTP ${res.status})`);
  return data as Attachment;
}
/** The run record behind a session's latest run (state machine: queued, running, retrying, passed, failed, cancelled, interrupted). */
export interface RunRecord { id: string; state: "queued" | "running" | "retrying" | "passed" | "failed" | "cancelled" | "interrupted"; outcome: string | null; attempt: number; maxAttempts: number; error: string | null; errorKind: string | null; retryOf: string | null; createdAt: string; finishedAt: string | null }
/** A run that ended without a result, as listed for retry. */
export interface DeadRun { id: string; session_id: string; target_url: string; state: "failed" | "interrupted"; attempt: number; max_attempts: number; error: string | null; error_kind: string | null; finished_at: string | null; retried: number }
export interface TestSession { id: string; target_url: string; state: SessionState; intake: { probe: Probe; questions: Question[]; answers: Record<string, unknown>; plan?: Plan }; run: RunSummary | null; latestRun?: RunRecord | null; messages: Message[] }
export interface NetEntry { id: number; method: string; url: string; status: number; type: string; ms: number; failure?: string; startedAt: string; requestHeaders?: Record<string, string>; requestBody?: string; responseHeaders?: Record<string, string>; responseBody?: string; mime?: string }
export interface Defect { id: string; kind: string; title: string; detail: string; url: string; at: string; screenshot?: string; consoleShot?: string; networkShot?: string; highlighted?: boolean; requestId?: number; source?: "rules" | "ai";
  verification?: "confirmed" | "suspected" | "not_reproduced" | "unverified"; verificationNote?: string; regression?: string }
/** WICE: the walk-through's live counters (discovery, testing and verification apart) and the manager's lanes. */
export interface WiceProgress { pages: number; inspected: number; light: number; reused: number; /** checked in this run (not reused) */ inspectedNow?: number; /** distinct problems among the failed cases */ problems?: number; /** distinct test cases run (executed counts page checks) */ casesRun?: number; elements: number; components: number; cases: number; executed: number; passed: number; failed: number; skipped: number; deferred: number; a11y: number; confirmed?: number; suspected?: number; notReproduced?: number; unverified?: number; regression?: number; ms: number }
export interface AgentsView { queued: number; started: number; done: number; failed: number; deferred: number; lanes: { lane: number; state: "idle" | "busy" | "closed"; task?: string; kind?: string; since?: number; done: number; failed: number }[] }
export interface AgentGoalResult { goal: { id: string; kind: "task" | "verify"; text: string; origin: "user" | "plan" | "fallback" }; outcome: string; reason: string; steps: { n: number; action: string; reason: string; ok: boolean; note?: string; ms: number }[] }
export interface AgentReport { used: boolean; model?: string; note?: string; calls: number; dropped: string[]; plannedChecks: string[]; goals: AgentGoalResult[]; summary?: string; summarySource?: "ai" | "rules" }
export interface Step { text: string; status: "info" | "pass" | "fail" | "warn"; at: string }
export interface RunSummary { outcome: string; startedAt: string; finishedAt: string; durationMs: number; pages: string[]; requests: number; failedRequests: number; defects: number; har?: string; final?: string; error?: string; steps: Step[]; login?: string; profile: string; agent?: AgentReport; timing?: RunTiming; /** Confirmed defects (the number every screen and report shows); `defects` counts raw findings. */ registry?: { active: number; release?: Release } }
/** Can the site launch? (core/release.ts) before = fix first, soon = fix soon after, later = small improvements. */
export type ReleaseVerdict = "not_ready" | "check_first" | "ready_fix_soon" | "ready" | "not_enough_tested";
export interface Release { verdict: ReleaseVerdict; before: number; soon: number; later: number; toCheck: number; headline: string; detail: string }
export interface SessionRow { id: string; target_url: string; state: SessionState; created_at: string; updated_at: string; created_by: string | null; verdict?: ReleaseVerdict | null }
export interface VaultItem { id: string; name: string; kind: "username" | "password" | "token" | "other"; hint: string; created_at: string }
export interface Member { id: string; email: string; name: string; role: Role; active: boolean; sso: boolean; has_password: boolean }

/** One browser x screen size of the cross-browser grid, run in its own sandbox. */
export interface GridCell { id: string; browser: string; viewport: "desktop" | "tablet" | "phone"; width: number; height: number; status: "queued" | "starting" | "running" | "done" | "error" | "skipped";
  isolation?: "microvm" | "docker" | "local"; sandbox?: string; pages?: number; issues?: number; titles?: string[]; thumb?: string; shot?: string; ms?: number; error?: string; version?: string }
export interface GridSettings { enabled: boolean; browsers: string[]; viewports: ("desktop" | "tablet" | "phone")[]; maxPages: number; concurrency: number; options: { browsers: string[]; viewports: string[] }; isolation: { tier: "microvm" | "docker" | "local"; note?: string } }

/** Defect registry (packages/data/src/registry.ts): one row per unique defect of a site, with a permanent BUG id. */
export type Severity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
export type Lifecycle = "OPEN" | "REOPENED" | "RESOLVED" | "INTERMITTENT" | "SUSPECTED" | "NOT_REPRODUCED" | "NEEDS_VERIFICATION" | "FALSE_POSITIVE" | "WONT_FIX";
export interface RegistryDefect {
  bug: string; bug_no: number; project: string; fingerprint: string; category: string; check_id: string; title: string;
  severity: Severity; severity_reason: string; status: Lifecycle; status_reason: string; manual: boolean; confidence: string; first_party: boolean;
  route: string; element: string; pages: string[]; environments: string[]; history: { run: string; at: string; seen: boolean; covered: boolean; confidence?: string }[];
  times_seen: number; first_seen: string; last_seen: string | null; first_session: string; last_session: string | null;
  seenThisRun?: boolean; change?: "new" | "reopened" | "resolved" | "persistent" | "unchanged"; defectIds?: string[];
}
export interface RegistryCounts {
  active: number; bySeverity: Record<Severity, number>; needsVerification: number; suspected: number; notReproduced: number; resolved: number;
  falsePositive: number; wontFix: number; informational: number; total: number;
  thisRun: { seen: number; new: number; reopened: number; resolved: number; persistent: number };
  release?: Release;
}
export interface RegistryProject { project: string; total: number; active: number; updated_at: string }
/** The latest completed run of a site, as the Defects page shows it. */
export interface LatestRun { sessionId: string; at: string; thisRun: { new: number; persistent: number; reopened: number; resolved: number } | null; modules: ModuleResult[]; seen: number[]; changes: Record<number, string> }
/** One defect's evidence: the latest run that checked it, and the occurrences of the latest run that saw it. */
export interface DefectEvidence {
  bug: string; latest?: { sessionId: string; at: string; seen: boolean; covered: boolean; status: string; reason?: string }; seenIn?: { sessionId: string; at: string };
  occurrences: { id: string; title: string; url: string; page: string; screenshot?: string; steps: string[]; expected?: string; actual?: string; detail: string; environment?: string }[];
}

/** One testing module in one run (the registry snapshot). NOT_TESTED / NOT_SELECTED / REQUIRES_ACCESS are never passed. */
export interface ModuleResult { id: string; label: string; support: string; selected: boolean; ran: boolean; status: "PASSED" | "FAILED" | "WARNING" | "PARTIAL" | "NOT_TESTED" | "NOT_SELECTED" | "REQUIRES_ACCESS"; active: number; unconfirmed: number; detail: string; tests?: { planned: number; executed: number; passed: number; failed: number; skipped: number; blocked: number; carriedOver: number; timedOut?: number; inconclusive?: number; flaky?: number; percent?: number } }

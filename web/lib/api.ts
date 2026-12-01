export class ApiError extends Error { constructor(public status: number, message: string, public code?: string) { super(message); } }

/** Same-origin fetch to the orchestrator (proxied). Unsafe methods carry the CSRF header the server requires. */
export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const res = await fetch(`/api${path}`, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...(method !== "GET" ? { "x-qa-csrf": "1" } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? `HTTP ${res.status}`, (data as { code?: string }).code);
  return data as T;
}

export type Role = "owner" | "admin" | "member";
export interface Me { user: { id: string; email: string; name: string; role: Role; mustChangePassword: boolean; sso: boolean }; workspaceId: string; workspaces: { id: string; name: string; role: Role }[] }
export interface Option { value: string; label: string }
export type Question =
  | { id: string; kind: "confirm"; prompt: string; required: true }
  | { id: string; kind: "choice"; prompt: string; options: Option[]; required: boolean; default?: string }
  | { id: string; kind: "multi"; prompt: string; options: Option[]; required: boolean; default?: string[] }
  | { id: string; kind: "text"; prompt: string; required: false; placeholder?: string }
  | { id: string; kind: "credential"; prompt: string; required: true };
export interface Probe { url: string; finalUrl: string; status: number; ms: number; title: string; spa: boolean; hasLogin: boolean; hasSignup: boolean; hasCart: boolean; hasCheckout: boolean; payments: string[]; error?: string }
export interface Plan { flows: string[]; credentials?: { label: string }; expected?: string; allowPlaceOrder: boolean; host: string }
export type SessionState = "idle" | "clarifying" | "ready" | "queued" | "running" | "defect_detected" | "completed" | "failed";
export interface Message { id: number; role: "ai" | "user" | "system"; body: { text: string; questions?: string[]; ready?: boolean; hint?: boolean; help?: boolean }; created_at: string }
export interface TestSession { id: string; target_url: string; state: SessionState; intake: { probe: Probe; questions: Question[]; answers: Record<string, unknown>; plan?: Plan }; run: RunSummary | null; messages: Message[] }
export interface NetEntry { id: number; method: string; url: string; status: number; type: string; ms: number; failure?: string; startedAt: string; requestHeaders?: Record<string, string>; requestBody?: string; responseHeaders?: Record<string, string>; responseBody?: string; mime?: string }
export interface Defect { id: string; kind: string; title: string; detail: string; url: string; at: string; screenshot?: string; consoleShot?: string; networkShot?: string; highlighted?: boolean; requestId?: number; source?: "rules" | "ai" }
export interface AgentGoalResult { goal: { id: string; kind: "task" | "verify"; text: string; origin: "user" | "plan" | "fallback" }; outcome: string; reason: string; steps: { n: number; action: string; reason: string; ok: boolean; note?: string; ms: number }[] }
export interface AgentReport { used: boolean; model?: string; note?: string; calls: number; dropped: string[]; plannedChecks: string[]; goals: AgentGoalResult[]; summary?: string; summarySource?: "ai" | "rules" }
export interface Step { text: string; status: "info" | "pass" | "fail" | "warn"; at: string }
export interface RunSummary { outcome: string; startedAt: string; finishedAt: string; durationMs: number; pages: string[]; requests: number; failedRequests: number; defects: number; har?: string; final?: string; error?: string; steps: Step[]; login?: string; profile: string; agent?: AgentReport }
export interface SessionRow { id: string; target_url: string; state: SessionState; created_at: string; updated_at: string; created_by: string | null }
export interface VaultItem { id: string; name: string; kind: "username" | "password" | "token" | "other"; hint: string; created_at: string }
export interface Member { id: string; email: string; name: string; role: Role; active: boolean; sso: boolean; has_password: boolean }

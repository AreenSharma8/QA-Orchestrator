/** A test session: probe, intake questions and answers, and the plan the run follows. */
export type SessionState = "idle" | "clarifying" | "ready" | "queued" | "running" | "defect_detected" | "completed" | "failed";
export interface Option { value: string; label: string; /** Second line (what it covers). */ hint?: string; /** Support badge: available, partial, not_available, requires_access. */ badge?: string; /** What this version runs, or what it needs. */ note?: string }
export type Question =
  | { id: string; kind: "confirm"; prompt: string; required: true }
  | { id: string; kind: "choice"; prompt: string; options: Option[]; required: boolean; default?: string }
  | { id: string; kind: "multi"; prompt: string; options: Option[]; required: boolean; default?: string[] }
  | { id: string; kind: "text"; prompt: string; required: false; placeholder?: string }
  | { id: string; kind: "credential"; prompt: string; required: true };
export interface Probe {
  url: string; finalUrl: string; status: number; ms: number; title: string; spa: boolean;
  hasLogin: boolean; hasSignup: boolean; hasCart: boolean; hasCheckout: boolean; payments: string[]; error?: string;
}
export type CredentialAnswer = { mode: "skip" } | { mode: "vault"; usernameId: string; passwordId: string };
export interface Intake { probe: Probe; questions: Question[]; answers: Record<string, unknown>; plan?: Plan; hints?: (string | { text: string; attachments?: string[] })[]; queuedAt?: string }
export interface Plan { flows: string[]; credentials?: { usernameId: string; passwordId: string; label: string }; expected?: string; allowPlaceOrder: boolean; /** A payment gateway in test mode may be used (proved by the site's own code), else Cash on Delivery. */ testPayments?: boolean; allowSignup?: boolean; signupFirst?: boolean; authorizedBy: string; host: string; /** quick | standard | full (packages/core/src/scan-profile.ts). */ scanProfile?: string; /** Testing modules chosen (packages/core/src/modules.ts); unset on older plans = every module this version runs. */ modules?: string[] }

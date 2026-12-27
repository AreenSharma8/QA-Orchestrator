/** A test session: probe, intake questions and answers, and the plan the run follows. */
export type SessionState = "idle" | "clarifying" | "ready" | "queued" | "running" | "defect_detected" | "completed" | "failed";
/** Whether a module will run under a scan profile, decided before the run (modules.ts moduleReadiness). */
export interface ModuleReadiness { runs: "yes" | "limited" | "no"; reason?: string; /** What makes it run: another scan profile, or a setting. */ fix?: { profile?: string; settings?: string } }
export interface Option { value: string; label: string; /** Second line (what it covers). */ hint?: string; /** Support badge: available, partial, not_available, requires_access. */ badge?: string; /** What this version runs, or what it needs. */ note?: string;
  /** Testing modules: whether it will run, per scan profile (quick, standard, full). */ readiness?: Record<string, ModuleReadiness> }
export type Question =
  | { id: string; kind: "confirm"; prompt: string; required: boolean }
  | { id: string; kind: "choice"; prompt: string; options: Option[]; required: boolean; default?: string }
  | { id: string; kind: "multi"; prompt: string; options: Option[]; required: boolean; default?: string[] }
  | { id: string; kind: "text"; prompt: string; required: false; placeholder?: string }
  | { id: string; kind: "credential"; prompt: string; required: boolean };
export interface Probe {
  url: string; finalUrl: string; status: number; ms: number; title: string; spa: boolean;
  hasLogin: boolean; hasSignup: boolean; hasCart: boolean; hasCheckout: boolean; payments: string[]; error?: string;
}
export type CredentialAnswer = { mode: "skip" } | { mode: "vault"; usernameId: string; passwordId: string };
export interface Intake { probe: Probe; questions: Question[]; answers: Record<string, unknown>; plan?: Plan; hints?: (string | { text: string; attachments?: string[] })[]; queuedAt?: string }
export interface Plan { flows: string[]; credentials?: { usernameId: string; passwordId: string; label: string };
  /** A second test account (vault ids), for the between-accounts check: account A must not see account B's details. */
  secondAccount?: { usernameId: string; passwordId: string; label: string };
  /** The owner's approval for test uploads (they stay on the site): this origin only, until the expiry. */
  uploadApproval?: { origin: string; approvedBy: string; expiresAt: string };
  /** The owner's written authorization to SUBMIT the site's forms with test values (writes): origin, id, expiry. */
  activeForms?: { origin: string; authorizationId: string; expiresAt: string };
  /** The owner says the first test account is a regular user (not an administrator): admin pages must refuse it. */
  firstAccountRegular?: boolean;
  /** The owner's written approval for account A to change account B's free-text details (writes), this origin only. */
  crossAccountWrites?: { origin: string; authorizationId: string; expiresAt: string };
  /** A test inbox (Mailpit-compatible API) the site's mail is sent to, for the e-mail flow checks. toAddress is generated per run. */
  emailInbox?: { apiUrl: string; toAddress: string; token?: string };
  /** The owner's requirements or acceptance criteria (one per line): the run maps each to the tests that cover it. */
  requirements?: string;
  /** Release sign-off: re-inspect every page (no reuse of unchanged pages) and extend Lighthouse and the grid to as many pages as time allows. */
  fullRetest?: boolean; expected?: string; allowPlaceOrder: boolean; /** A payment gateway in test mode may be used (proved by the site's own code), else Cash on Delivery. */ testPayments?: boolean; allowSignup?: boolean; signupFirst?: boolean; authorizedBy: string; host: string; /** quick | standard | full (packages/core/src/scan-profile.ts). */ scanProfile?: string; /** Testing modules chosen (packages/core/src/modules.ts); unset on older plans = every module this version runs. */ modules?: string[]; /** The site's API description (OpenAPI / Swagger: a URL, or the JSON or YAML itself) for contract testing; unset = look at the usual published places. */ apiSpec?: string; /** The site's code on GitHub: dependency and secret checks (Security) and the API routes it defines (API & backend). */ repository?: { url: string }; /** A GitHub pull request link: the API & backend module reads its changed files and checks the pages and endpoints they affect. */ pullRequest?: { url: string }; /** Backend API addresses the site's pages call (hosts), named in the setup; others are recognised by name (core/triage.ts backendHosts). */ apiHosts?: string[]; /** Load testing: the owner's approval record and the profile to run (both required; nothing is sent without them). */ loadApproval?: import("./safety-policy.ts").LoadApproval; loadProfile?: { mode: "load" | "stress" | "spike" | "soak"; vus: number; durationSeconds: number; rps?: number; paths: string[] }; /** Active security testing for this site (input probes): only with a written authorization and an expiry (core/safety-policy.ts). */ securityScope?: { origin: string; allowedHosts: string[]; mode: "passive" | "active"; authorizationId?: string; expiresAt?: string } }

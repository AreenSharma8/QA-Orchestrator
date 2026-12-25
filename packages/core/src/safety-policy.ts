/**
 * The safe-execution policy (blueprint §7, §9, §12, §16, §24): intrusive testing never starts without a current,
 * scoped approval, and secrets are redacted before anything is persisted or exported. Each gate throws with the reason;
 * a runner that catches it reports the test BLOCKED with that reason (never silently skipped, never run anyway).
 */
export class PolicyBlocked extends Error { constructor(message: string) { super(message); this.name = "PolicyBlocked"; } }
const live = (expiresAt?: string, now = Date.now()) => !!expiresAt && Date.parse(expiresAt) > now;

// ---------------- load and stress ----------------
export interface LoadApproval {
  approvedBy: string; targetOrigin: string; environment: "staging" | "production";
  maxVus: number; maxRps: number; durationSeconds: number; stopErrorRatePct: number; stopP95Ms?: number;
  approvedAt: string; expiresAt: string;
}
export function assertLoadApproval(a: LoadApproval | undefined, target: URL, requested: { vus: number; rps?: number; durationSeconds: number }, now = Date.now()) {
  if (!a) throw new PolicyBlocked("Load test blocked: no approval record");
  if (!a.approvedBy.trim()) throw new PolicyBlocked("Load test blocked: the approval does not name who approved it");
  if (target.origin !== a.targetOrigin) throw new PolicyBlocked(`Load test blocked: ${target.origin} is not the approved target (${a.targetOrigin})`);
  if (!live(a.expiresAt, now)) throw new PolicyBlocked("Load test blocked: the approval has expired");
  if (requested.vus > a.maxVus) throw new PolicyBlocked(`Load test blocked: ${requested.vus} virtual users exceed the approved ${a.maxVus}`);
  if ((requested.rps ?? 0) > a.maxRps) throw new PolicyBlocked(`Load test blocked: ${requested.rps} requests/s exceed the approved ${a.maxRps}`);
  if (requested.durationSeconds > a.durationSeconds) throw new PolicyBlocked(`Load test blocked: ${requested.durationSeconds} s exceeds the approved ${a.durationSeconds} s`);
  if (!(a.stopErrorRatePct > 0 && a.stopErrorRatePct <= 50)) throw new PolicyBlocked("Load test blocked: the approval has no valid error-rate stop threshold");
}

// ---------------- security scope ----------------
export interface SecurityScope { origin: string; allowedHosts: string[]; mode: "passive" | "active"; authorizationId?: string; expiresAt?: string }
export function validateSecurityScope(scope: SecurityScope, target: URL, now = Date.now()) {
  const host = target.hostname.replace(/^www\./, ""), own = new URL(scope.origin).hostname.replace(/^www\./, "");
  if (target.origin !== scope.origin && host !== own && !scope.allowedHosts.includes(target.hostname)) throw new PolicyBlocked(`Security test blocked: ${target.hostname} is outside the approved scope`);
  if (scope.mode === "active" && (!scope.authorizationId || !live(scope.expiresAt, now))) throw new PolicyBlocked("Active security testing requires a current, written authorization");
}

// ---------------- fault injection ----------------
export interface FaultScenario {
  id: string; targetService: "api" | "db" | "cache" | "queue" | "network"; action: "delay" | "disconnect" | "restart" | "reject";
  durationMs: number; environment: "isolated-test" | "staging" | "production"; approvalId?: string; rollback?: string;
}
export const FAULT_MAX_MS = 60_000;
export function assertFaultScenarioAllowed(s: FaultScenario) {
  if (!s.approvalId) throw new PolicyBlocked("Fault injection requires an approval");
  if (s.environment !== "isolated-test" && s.environment !== "staging") throw new PolicyBlocked("Fault injection is blocked outside an isolated test or staging environment");
  if (s.durationMs > FAULT_MAX_MS) throw new PolicyBlocked(`Fault duration ${s.durationMs} ms exceeds the ${FAULT_MAX_MS} ms safety cap`);
  if (!s.rollback?.trim()) throw new PolicyBlocked("Fault injection requires a rollback action");
}

// ---------------- data checks ----------------
export interface DataCheck { id: string; kind: "crud" | "constraint" | "transaction" | "concurrency" | "migration" | "backup_restore"; environment: "isolated-test" | "staging" | "production-readonly"; destructive: boolean; approvalId?: string }
export function validateDataCheck(c: DataCheck) {
  if (c.destructive && c.environment === "production-readonly") throw new PolicyBlocked("Destructive database checks are forbidden in production");
  if (c.destructive && !c.approvalId) throw new PolicyBlocked("Destructive data checks require an approval");
}

// ---------------- redaction ----------------
/** Removes secrets from text before it is stored or exported: bearer tokens, credentials in URLs and forms, cookies, card numbers. */
export function redactSensitive(input: string): string {
  return input
    .replace(/(authorization\s*[:=]\s*(?:bearer|basic)\s+)[^\s"',;]+/gi, "$1[REDACTED]")
    .replace(/((?:^|[?&\s"',{])(?:password|passwd|pwd|pass|token|access_token|refresh_token|id_token|secret|client_secret|api[_-]?key|apikey|session|sessionid)\s*["']?\s*[=:]\s*["']?)[^&\s"',}]+/gi, "$1[REDACTED]")
    .replace(/((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/\b(?:\d[ -]?){13,19}\b/g, (m) => (luhn(m.replace(/\D/g, "")) ? "[REDACTED CARD]" : m));
}
function luhn(d: string) {
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) { let x = Number(d[d.length - 1 - i]); if (i % 2) { x *= 2; if (x > 9) x -= 9; } sum += x; }
  return sum % 10 === 0;
}

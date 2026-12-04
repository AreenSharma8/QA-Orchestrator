import { scrubText } from "./scrub.ts";

/**
 * Central redaction: the one place that decides what is hidden before anything leaves a run — live events, stored
 * events, evidence uploads, AI calls, logs and reports all pass through redactText / redactDeep.
 *
 * Two layers:
 *   - patterns that are always secret (API keys, bearer tokens, password/token fields in JSON and forms);
 *   - the values a run registered as secret (test account, vault data, form values the tester typed), in plain,
 *     JSON-escaped and URL-encoded form. A run registers them when it starts and forgets them when it ends.
 * Redaction is idempotent, so a value redacted early (by the runner) and again at the exit is unchanged.
 */
const registry = new Map<string, Set<string>>();
const MIN_LEN = 4; // shorter values would hide ordinary words

export function registerSecrets(scope: string, values: Iterable<string | undefined | null>) {
  const set = registry.get(scope) ?? new Set<string>();
  for (const v of values) { const t = String(v ?? "").trim(); if (t.length >= MIN_LEN) set.add(t); }
  registry.set(scope, set);
}
export function forgetSecrets(scope: string) { registry.delete(scope); }
/** The secrets of one scope, or of every active scope (for exits that do not know which run they serve, e.g. logs). */
export function secretsFor(scope?: string): string[] {
  if (scope) return [...(registry.get(scope) ?? [])];
  const all = new Set<string>(); for (const s of registry.values()) for (const v of s) all.add(v);
  return [...all].sort((a, b) => b.length - a.length); // longest first: a secret containing another is hidden whole
}

export function redactText(text: string, scope?: string): string;
export function redactText(text: string | undefined, scope?: string): string | undefined;
export function redactText(text: string | undefined, scope?: string): string | undefined {
  return scrubText(text, secretsFor(scope));
}
/** Redacts every string in a JSON-like value (object keys are kept). */
export function redactDeep<T>(value: T, scope?: string): T {
  const secrets = secretsFor(scope);
  const walk = (v: unknown): unknown => typeof v === "string" ? scrubText(v, secrets)
    : Array.isArray(v) ? v.map(walk)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]))
    : v;
  return walk(value) as T;
}

let consoleWrapped = false;
/** Makes console.log/info/warn/error in this process pass through redaction (the log exit). Idempotent. */
export function redactConsole() {
  if (consoleWrapped) return; consoleWrapped = true;
  for (const k of ["log", "info", "warn", "error"] as const) {
    const orig = console[k].bind(console);
    console[k] = (...args: unknown[]) => orig(...args.map((a) => typeof a === "string" ? redactText(a)
      : a instanceof Error ? Object.assign(new Error(redactText(a.message)), { stack: redactText(a.stack), name: a.name }) : a));
  }
}

/** What a live run takes and returns (live-run.ts), and how long it waits for the tester. */
import type { Defect, LiveEvent } from "@qa/data/bus.ts";
import type { Plan } from "@qa/core/session.ts";
import type { Profile } from "@qa/core/profiles.ts";
import type { AgentReport, DecisionCache, FormField, Hint, TestDatum } from "./agent.ts";

export interface RunInput {
  target: string; plan: Plan; outDir: string; profile: Profile;
  credentials?: { username: string; password: string; name?: string };
  /** A second test account (between-accounts check): account A's pages must not show account B's username. */
  secondCredentials?: { username: string; password: string };
  /** A read-only connection to a test or replica database (Settings → Database), for the data-integrity checks. */ dataUrl?: string;
  data?: TestDatum[];
  isCancelled: () => Promise<boolean>; emit: (e: LiveEvent) => void; deadline: number;
  /** Hints the tester typed into the session chat while the run is going (oldest first), with any screenshots they attached. */
  hints?: () => Promise<(string | Hint)[]>;
  /** The Cross-browser module (the worker's sandboxed grid), run in its place in the module order; it returns its issues. */
  crossBrowser?: { reserveMs: number; run: (x: { pages: string[]; network: { method?: string; url: string; status?: number; failure?: string }[]; step: (text: string, status?: "info" | "pass" | "fail" | "warn") => void; deadline: number }) => Promise<Defect[]> };
  /** When the session was queued (for the queue wait in the timing). */
  queuedAt?: string;
  /** Posts a request for form values to the session chat (id, text, fields). */
  askInputs?: (req: { id: string; text: string; fields: FormField[] }) => Promise<void>;
  /** The tester's answer to a request: values by field key, null when they skipped, undefined while unanswered. */
  inputAnswer?: (id: string) => Promise<Record<string, string> | null | undefined>;
  /** Posts the AI agent's question to the session chat. */
  ask?: (text: string) => Promise<void>;
  /** The workspace the run belongs to (its knowledge: labels and runs are kept per workspace). */
  workspaceId?: string;
  /** Remembered agent decisions for this workspace and site (Phase 5). */
  decisions?: DecisionCache;
  /** The workflow cache for this workspace and site: finished AI tasks replayed without the model, healed when stale. */
  workflows?: import("@qa/core/workflows.ts").WorkflowCache;
}
/**
 * How long a stuck AI agent waits for a tester hint: QA_AGENT_HELP_WAIT_S, else 60 s when someone is watching
 * (visible browser, or the tester already sent a hint in this run) and 0 (no waiting) otherwise.
 */
/** How long the run waits for form values in the chat: QA_INPUT_WAIT_S, else 180 s when someone is watching, else 0 (no asking). */
export function inputWaitSeconds(watching: boolean): number {
  const v = process.env.QA_INPUT_WAIT_S;
  if (v !== undefined && v !== "" && Number.isFinite(Number(v))) return Math.max(0, Math.min(900, Number(v)));
  return watching ? 180 : 0;
}
export function helpWaitSeconds(watching: boolean): number {
  const v = process.env.QA_AGENT_HELP_WAIT_S;
  if (v !== undefined && v !== "" && Number.isFinite(Number(v))) return Math.max(0, Math.min(600, Number(v)));
  return watching ? 60 : 0;
}
export interface RunSummary {
  outcome: "completed" | "defect_detected" | "cancelled" | "failed"; startedAt: string; finishedAt: string; durationMs: number;
  pages: string[]; requests: number; failedRequests: number; defects: number; har?: string; final?: string; error?: string;
  steps: { text: string; status: string; at: string }[]; login?: "passed" | "failed" | "skipped"; profile: string; agent?: AgentReport;
  browser?: string; appBuild?: string; trace?: string; traceNote?: string; console?: string;
  /** The machine the browser ran on and the window size, as the bug reports state them. */ os?: string; viewport?: string;
  /** The site's own backend on other addresses (counted as first-party by the API checks and the registry). */ backendHosts?: string[];
  uiPages?: number; security?: { findings: number; high: number; medium: number; zapRan: boolean; note: string };
  timing?: RunTiming;
  /** Tester messages that came in too late to be carried out (a rerun from the chat includes them). */
  unfollowed?: string[];
  /** The defect registry after this run (unique defects, by status and severity; one source for every screen and report). */
  registry?: import("@qa/data/registry.ts").RegistryCounts;
  /** The scan profile the run used (quick, standard, full): runs are compared only within the same profile. */
  scanProfile?: string;
}
/** How long each part of the run took, and the model calls (count, total, average, slowest, with an image or not). */
export interface RunTiming {
  queuedMs?: number; warmUpMs?: number;
  stages: { name: string; startedAt: string; ms: number; parallel?: boolean }[];
  ai: { calls: number; totalMs: number; avgMs: number; withImage: number; textOnly: number; interrupted: number; slowest?: { kind: string; ms: number } };
}
